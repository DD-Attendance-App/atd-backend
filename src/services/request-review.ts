import { isDeepStrictEqual } from 'node:util'
import type { FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { getDb } from '../db/supabase.js'
import { requireCompanyId } from '../lib/company-scope.js'
import { resolveWarehouseFilter } from '../lib/warehouse-scope.js'
import { adminActor, writeAuditLog } from './audit-log.js'

export const defaultStatus: Record<string, string | null> = {
  leave: 'L', half_day: 'H', ot_claim: 'OT', correction: null, self_mark: 'P', leave_cancel: null,
}
export const calendarDay = z.string().date().refine(s => !s.startsWith('0000'))
const uuid = z.string().uuid()
const decision = z.enum(['approved', 'rejected'])
const mark = z.object({ revision: uuid, status: z.string().min(1), ot_hours: z.number().finite().nullable() }).strict()
const details = z.object({
  id: uuid, employee_id: uuid, warehouse_id: uuid.nullable(),
  request_type: z.enum(['leave', 'half_day', 'ot_claim', 'correction', 'self_mark', 'leave_cancel']),
  date_from: calendarDay, date_to: calendarDay.nullable(),
  requested_status: z.string().nullable(), ot_hours: z.number().finite().nullable(), reason: z.string().nullable(),
  leave_type_id: uuid.nullable().optional(),
  leave_days: z.number().finite().nullable().optional(),
  cancels_request_id: uuid.nullable().optional(),
}).strict()
const snapshot = details.extend({ marks: z.record(calendarDay, mark) })
const receipt = z.object({
  request_id: uuid, status: decision, applied: z.number().int().nonnegative(),
  reviewed_by: uuid, reviewed_at: z.string().datetime({ offset: true }),
})
const unavailable = 'Request review is unavailable. Check the request status before trying again.'
const conflict = 'The request or attendance changed, or the period is locked. Refresh and review before deciding.'
const unknown = 'The decision could not be confirmed. Check the request status before trying again.'

type Scope = { company: string; warehouses: string[] | null }
async function access(req: FastifyRequest, reply: FastifyReply): Promise<Scope | undefined> {
  const { warehouse_id } = req.query as { warehouse_id?: string }
  const company = await requireCompanyId(req, reply)
  if (!company.ok) return
  if (company.legacy) {
    reply.code(503).send({ error: unavailable })
    return
  }
  if (!uuid.safeParse(company.companyId).success || company.companyId !== req.admin!.company_id) {
    reply.code(403).send({ error: 'Select an authorized company first.' })
    return
  }
  if (warehouse_id !== undefined && !uuid.safeParse(warehouse_id).success) {
    reply.code(400).send({ error: 'Invalid warehouse.' })
    return
  }
  // Platform accounts can select a company without a membership. Ensure it
  // is eligible too, before returning employee or request details.
  if (req.admin!.is_super_admin) {
    const { data, error } = await getDb().from('companies').select('status').eq('id', company.companyId).maybeSingle()
    if (error) throw new Error()
    if (!data || !['active', 'trial'].includes(data.status)) {
      reply.code(403).send({ error: 'Company unavailable.' })
      return
    }
  }
  const scope = resolveWarehouseFilter(req.admin!, warehouse_id, reply)
  if (scope.ok) return { company: company.companyId, warehouses: scope.filterIds }
}

function scopedRequests({ company, warehouses }: Scope) {
  let q = getDb().from('attendance_requests')
    .select(`
      id, company_id, employee_id, request_type, date_from, date_to, requested_status, ot_hours,
      leave_type_id, leave_days, cancels_request_id,
      reason, status, review_note, reviewed_at, reviewed_by, created_at,
      employees!inner(id, name, emp_code, warehouse_id, company_id, is_active, joining_date, warehouses(company_id))
    `)
    .eq('company_id', company).eq('employees.company_id', company)
  if (warehouses) q = q.in('employees.warehouse_id', warehouses)
  return q
}

type Joined<T> = T | T[] | null
type Employee = {
  id: string; name: string; emp_code: string; company_id: string; warehouse_id: string | null
  is_active: boolean; joining_date: string; warehouses: Joined<{ company_id: string }>
}

function relationship(row: { company_id: string; employee_id: string; employees: Joined<Employee> }, scope: Scope) {
  const employee = Array.isArray(row.employees) ? row.employees[0] : row.employees
  const warehouse = Array.isArray(employee?.warehouses) ? employee.warehouses[0] : employee?.warehouses
  if (!employee || employee.id !== row.employee_id || employee.company_id !== scope.company
    || row.company_id !== scope.company || (employee.warehouse_id && warehouse?.company_id !== scope.company)
    || (scope.warehouses && (!employee.warehouse_id || !scope.warehouses.includes(employee.warehouse_id)))) return
  return employee
}

export async function listRequests(req: FastifyRequest, reply: FastifyReply) {
  try {
    const scope = await access(req, reply)
    if (!scope) return
    const { status } = req.query as { status?: string }
    let q = scopedRequests(scope).order('created_at', { ascending: false })
    if (status) q = q.eq('status', status)
    const { data, error } = await q
    if (error || !data) throw new Error()
    const requests = data.flatMap(row => {
      const employee = relationship(row, scope)
      if (!employee) return []
      if (row.status === 'pending' && (!employee.is_active || !employee.joining_date
        || !calendarDay.safeParse(row.date_from).success || row.date_from < employee.joining_date
        || (row.date_to != null && (!calendarDay.safeParse(row.date_to).success || row.date_to < row.date_from)))) return []
      const { id, name, emp_code, warehouse_id } = employee
      return [{ ...row, employees: { id, name, emp_code, warehouse_id } }]
    })
    return { requests: await verifyApprovals(requests) }
  } catch {
    return reply.code(503).send({ error: unavailable })
  }
}

type RequestDetails = Omit<z.infer<typeof details>, 'warehouse_id'>
type Marks = z.infer<typeof snapshot>['marks']

function targetFor(request: RequestDetails) {
  return request.requested_status?.trim() || defaultStatus[request.request_type]
}

function dayCount(request: RequestDetails) {
  // ISO date-only strings use UTC. No local-midnight conversions or DST offsets.
  return 1 + (Date.parse(request.date_to ?? request.date_from) - Date.parse(request.date_from)) / 86400000
}

function complete(request: RequestDetails, marks: Marks) {
  if (request.request_type === 'leave_cancel') return true
  const target = targetFor(request)
  const end = request.date_to ?? request.date_from
  const entries = Object.entries(marks).filter(([date]) => date >= request.date_from && date <= end)
  return entries.length === dayCount(request) && entries.every(([, m]) =>
    m.status === target && (request.request_type !== 'ot_claim' || request.ot_hours == null || m.ot_hours === request.ot_hours))
}

// Sparse marks for a single preview or a batch of approved list items. Missing
// entries in a preview must still be absent when the transaction executes.
async function readMarks(company: string, requests: RequestDetails[]) {
  const marks = new Map<string, Marks>()
  let read = 0
  let total: number | undefined
  do {
    let query = getDb().from('attendance_records')
      .select('employee_id, date, status, ot_hours, revision', { count: 'exact' })
      .eq('company_id', company)
    if (requests.length === 1) {
      const r = requests[0]
      query = query.eq('employee_id', r.employee_id).gte('date', r.date_from).lte('date', r.date_to ?? r.date_from)
    } else {
      // Only validated UUIDs and calendar dates from stored, scoped requests.
      query = query.or(requests.map(r =>
        `and(employee_id.eq.${r.employee_id},date.gte.${r.date_from},date.lte.${r.date_to ?? r.date_from})`).join(','))
    }
    const { error, data, count } = await query.order('employee_id').order('date').range(read, read + 499)
    if (error || !data || count == null || (total !== undefined && total !== count)
      || read + data.length > count || (!data.length && read < count)) throw new Error()
    total = count
    for (const { employee_id, date, ...value } of data) {
      const days = marks.get(employee_id) ?? {}
      if (!calendarDay.safeParse(date).success || days[date] || !requests.some(r =>
        r.employee_id === employee_id && date >= r.date_from && date <= (r.date_to ?? r.date_from))) throw new Error()
      days[date] = mark.parse(value)
      marks.set(employee_id, days)
    }
    read += data.length
  } while (read < total)
  return marks
}

const historical = details.omit({ warehouse_id: true }).extend({ company_id: uuid }).strip()

// Older status-first approvals may be incomplete. Preserve the stored decision,
// but never present it as verified unless every required day still matches.
export async function verifyApprovals<T extends { id: string; status: string }>(rows: T[]) {
  const byCompany = new Map<string, RequestDetails[]>()
  const verified = new Set<string>()
  for (const row of rows) {
    if (row.status !== 'approved') continue
    const parsed = historical.safeParse(row)
    if (!parsed.success || dayCount(parsed.data) < 1) continue
    const { company_id, ...request } = parsed.data
    const group = byCompany.get(company_id) ?? []
    group.push(request)
    byCompany.set(company_id, group)
  }
  for (const [company, requests] of byCompany) {
    // Bound PostgREST filter length without issuing one query per request.
    for (let i = 0; i < requests.length; i += 25) {
      const batch = requests.slice(i, i + 25)
      try {
        const marks = await readMarks(company, batch)
        for (const r of batch) if (complete(r, marks.get(r.employee_id) ?? {})) verified.add(r.id)
      } catch {
        // Failed reads must leave these badges unverified. No repair writes.
        break
      }
    }
  }
  return rows.map(row => row.status === 'approved' ? { ...row, attendance_verified: verified.has(row.id) } : row)
}

async function loadReview(req: FastifyRequest, reply: FastifyReply, writing: boolean) {
  const scope = await access(req, reply)
  if (!scope) return
  const { id } = req.params as { id: string }
  if (!uuid.safeParse(id).success) {
    reply.code(400).send({ error: 'Invalid request ID.' })
    return
  }
  const { data: row, error } = await scopedRequests(scope).eq('id', id).maybeSingle()
  if (error) throw new Error()
  const employee = row && relationship(row, scope)
  if (!row || row.id !== id || !employee || !employee.is_active) {
    reply.code(404).send({ error: 'Request unavailable.' })
    return
  }
  if (writing && row.status !== 'pending') {
    reply.code(409).send({ error: 'Already reviewed. Refresh to see the decision.' })
    return
  }
  const parsed = details.safeParse({
    id, employee_id: row.employee_id, warehouse_id: employee.warehouse_id, request_type: row.request_type,
    date_from: row.date_from, date_to: row.date_to, requested_status: row.requested_status,
    ot_hours: row.ot_hours, reason: row.reason,
    leave_type_id: row.leave_type_id ?? null,
    leave_days: row.leave_days != null ? Number(row.leave_days) : null,
    cancels_request_id: row.cancels_request_id ?? null,
  })
  if (!parsed.success || (row.date_to && row.date_to < row.date_from)
    || !employee.joining_date || row.date_from < employee.joining_date) {
    reply.code(422).send({ error: 'Invalid request details or dates. Check the employee joining date and request range.' })
    return
  }
  const request = parsed.data
  const target = request.request_type === 'leave_cancel' ? null : targetFor(request)
  if (!target && request.request_type !== 'leave_cancel') {
    reply.code(422).send({ error: 'The correction needs an attendance code.' })
    return
  }
  const days = dayCount(request)
  const marks = (await readMarks(scope.company, [request])).get(request.employee_id) ?? {}
  const expected = { ...request, marks }
  const prior = receipt.safeParse({
    request_id: id, status: row.status, reviewed_by: row.reviewed_by, reviewed_at: row.reviewed_at,
    applied: row.status === 'approved' ? days : 0,
  })
  const outcome = prior.success && (row.status === 'rejected' || complete(request, marks)) ? prior.data : null
  return { scope, preview: { status: row.status, expected, days, target, outcome } }
}

export async function previewRequest(req: FastifyRequest, reply: FastifyReply) {
  try {
    const result = await loadReview(req, reply, false)
    if (result) return reply.header('Cache-Control', 'no-store').send(result.preview)
  } catch {
    return reply.code(503).send({ error: unavailable })
  }
}

const reviewSchema = z.object({
  decision, expected: snapshot, review_note: z.string().nullish(),
}).strict()

export async function decideRequest(req: FastifyRequest, reply: FastifyReply) {
  const parsed = reviewSchema.safeParse(req.body)
  if (!parsed.success) {
    return reply.code(428).send({ error: 'Update the app and review the latest attendance before deciding.' })
  }
  const { decision, expected, review_note } = parsed.data
  let attempted = false
  try {
    const review = await loadReview(req, reply, true)
    if (!review) return
    const { scope, preview } = review
    if (!isDeepStrictEqual(expected, preview.expected)) return reply.code(409).send({ error: conflict })

    // Only this RPC can write. No status-first or per-day fallback.
    attempted = true
    const { data, error } = await getDb().rpc('review_attendance_request_v1', {
      p_request: expected.id, p_company: scope.company, p_warehouses: scope.warehouses,
      p_reviewer: req.admin!.id, p_decision: decision, p_note: review_note ?? null, p_expected: preview.expected,
    })
    if (error) {
      if (error.code === 'PT409') return reply.code(409).send({ error: conflict })
      if (error.code === 'PT403') return reply.code(403).send({ error: 'Request access changed.' })
      if (['PGRST202', '42883', '42703', '42P01', '42501', 'PT503'].includes(error.code)) {
        return reply.code(503).send({ error: unavailable })
      }
      return reply.code(502).send({ error: unknown })
    }
    const result = receipt.safeParse(data)
    const appliedExpected = decision === 'approved'
      ? (expected.request_type === 'leave_cancel' ? 0 : preview.days)
      : 0
    if (!result.success || result.data.request_id !== expected.id || result.data.status !== decision
      || result.data.reviewed_by !== req.admin!.id || result.data.applied !== appliedExpected) {
      return reply.code(502).send({ error: unknown })
    }
    const actor = adminActor(req)
    const otLeave = ['leave', 'half_day', 'leave_cancel', 'ot_claim'].includes(expected.request_type)
    await writeAuditLog({
      companyId: scope.company,
      category: otLeave ? 'attendance' : 'attendance',
      action: otLeave && expected.request_type === 'ot_claim'
        ? `ot_${decision}`
        : `${expected.request_type}_${decision}`,
      entityType: 'attendance_request',
      entityId: expected.id,
      actorUserId: actor.actorUserId,
      actorLabel: actor.actorLabel,
      metadata: {
        request_type: expected.request_type,
        date_from: expected.date_from,
        date_to: expected.date_to,
        applied: result.data.applied,
      },
    }).catch(() => undefined)
    return { outcome: result.data }
  } catch {
    return reply.code(attempted ? 502 : 503).send({ error: attempted ? unknown : unavailable })
  }
}
