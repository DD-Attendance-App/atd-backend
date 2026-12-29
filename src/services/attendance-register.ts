import type { FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { getDb } from '../db/supabase.js'
import { requireCompanyId } from '../lib/company-scope.js'
import { isDateWithinEmployment } from '../lib/employee-eligibility.js'
import { resolveWarehouseFilter } from '../lib/warehouse-scope.js'
import { adminActor, writeAuditLog } from './audit-log.js'
import { loadCalendarRange, type DayKind } from './attendance-calendar.js'

const id = z.string().uuid().toLowerCase()
const day = z.string().date().refine(value => !value.startsWith('0000'))
const scope = z.object({ date: day, warehouse_id: id.nullish() }).strict()
const target = z.object({ employee_id: id, warehouse_id: id.nullable() })
const batch = scope.extend({
  changes: z.array(z.discriminatedUnion('op', [
    target.extend({ op: z.literal('set'), status: z.string().trim().min(1).max(10), expected: id.nullable() }).strict(),
    target.extend({ op: z.literal('clear'), expected: id }).strict(),
  ])).min(1),
}).strict()

const unavailable = 'Attendance could not be verified. Refresh the register or contact your administrator.'
const refresh = 'Refresh attendance and update the app before saving.'
const reasons = {
  stale: 'the mark changed',
  protected: 'approved attendance or finalized payroll protects this day',
  metadata: 'notes, overtime or linked data must be reviewed before clearing',
  moved: 'employee eligibility or warehouse changed',
  status: 'the attendance code is no longer available',
}

async function access(req: FastifyRequest, reply: FastifyReply, warehouse?: string | null) {
  const company = await requireCompanyId(req, reply)
  if (!company.ok) return
  if (company.legacy || !company.companyId || company.companyId !== req.admin!.company_id) {
    reply.code(403).send({ error: 'Select an authorized company first.' })
    return
  }
  const warehouses = resolveWarehouseFilter(req.admin!, warehouse ?? undefined, reply)
  if (!warehouses.ok) return
  return { companyId: company.companyId, warehouses: warehouses.filterIds }
}

type Access = { companyId: string; warehouses: string[] | null }
type RegisterRow = {
  id: string; warehouse_id: string | null; name: string; emp_code: string
  status: string | null; revision: string | null; protected: boolean
  day_kind?: DayKind
}

// Left embeds preserve a real blank. A missing embed, duplicate mark, failed page
// or partial count is never evidence that an employee has no attendance.
async function readDay({ companyId, warehouses }: Access, date: string) {
  const db = getDb()
  const { data: settings, error, count } = await db.from('attendance_settings')
    .select('code, label, color, text_color, sort_order, is_active', { count: 'exact' })
    .eq('company_id', companyId).eq('is_active', true).order('sort_order')
  if (error || !settings || count !== settings.length || new Set(settings.map(s => s.code)).size !== count) {
    throw new Error(unavailable)
  }

  const employees = new Map<string, RegisterRow>()
  let total: number | undefined
  do {
    let query = db.from('employees')
      .select('id, name, emp_code, warehouse_id, company_id, joining_date, exit_date, last_working_day, attendance_records(company_id, status, revision), attendance_requests(id), monthly_salary(is_finalized)', { count: 'exact' })
      .eq('company_id', companyId).eq('is_active', true).lte('joining_date', date)
      .eq('attendance_records.date', date)
      .eq('attendance_requests.status', 'approved').lte('attendance_requests.date_from', date)
      .or(`date_from.eq.${date},date_to.gte.${date}`, { referencedTable: 'attendance_requests' })
      .eq('monthly_salary.month', Number(date.slice(5, 7))).eq('monthly_salary.year', Number(date.slice(0, 4)))
      .order('emp_code').order('id')
    if (warehouses) query = query.in('warehouse_id', warehouses)
    const result = await query.range(employees.size, employees.size + 499)
    if (result.error || !result.data || result.count == null
      || (total !== undefined && total !== result.count)
      || (!result.data.length && employees.size < result.count)
      || employees.size + result.data.length > result.count) throw new Error(unavailable)
    total = result.count
    for (const row of result.data) {
      const marks = row.attendance_records
      if (employees.has(row.id) || row.company_id !== companyId || (warehouses && !warehouses.includes(row.warehouse_id))
        || !Array.isArray(marks) || marks.length > 1 || !Array.isArray(row.attendance_requests)
        || !Array.isArray(row.monthly_salary)
        || !isDateWithinEmployment(date, row)) throw new Error(unavailable)
      const mark = marks[0]
      if (marks.length && (!mark || mark.company_id !== companyId || !mark.status || !id.safeParse(mark.revision).success)) {
        throw new Error(unavailable)
      }
      employees.set(row.id, {
        id: row.id, name: row.name, emp_code: row.emp_code, warehouse_id: row.warehouse_id,
        status: mark?.status ?? null, revision: mark?.revision ?? null,
        protected: row.attendance_requests.length > 0 || row.monthly_salary.some(s => s.is_finalized),
      })
    }
  } while (employees.size < total)
  return { employees, settings }
}

export async function getAttendanceDay(req: FastifyRequest, reply: FastifyReply) {
  const parsed = scope.safeParse(req.query)
  if (!parsed.success) return reply.code(400).send({ error: 'Invalid attendance date or warehouse.' })
  const { date, warehouse_id } = parsed.data
  try {
    const allowed = await access(req, reply, warehouse_id)
    if (!allowed) return
    const { employees, settings } = await readDay(allowed, date)
    const classify = await loadCalendarRange(allowed.companyId, [date])
    return {
      date, company_id: allowed.companyId, warehouse_id: warehouse_id ?? null, complete: true,
      count: employees.size,
      employees: [...employees.values()].map(row => ({ ...row, day_kind: classify(row.warehouse_id, date) })),
      settings,
    }
  } catch {
    return reply.code(503).send({ error: unavailable })
  }
}

export async function applyAttendanceDayChanges(
  allowed: Access,
  date: string,
  changes: z.infer<typeof batch>['changes'],
): Promise<{ saved: number; date: string; records: unknown[] }> {
  const conflict = (key: string, reason: keyof typeof reasons) => {
    const position = changes.findIndex(c => c.employee_id === key)
    const err = new Error(`Change ${position + 1} on ${date} was blocked because ${reasons[reason]}.`)
    Object.assign(err, { code: 'PT409', details: key, reason })
    throw err
  }
  const { employees, settings } = await readDay(allowed, date)
  for (const change of changes) {
    const row = employees.get(change.employee_id)
    if (!row || row.warehouse_id !== change.warehouse_id) {
      throw Object.assign(new Error('Employee unavailable for this company, warehouse or date.'), { statusCode: 403 })
    }
    if (change.op === 'set' && !settings.some(s => s.code === change.status)) {
      throw Object.assign(new Error('Select an active attendance code.'), { statusCode: 400 })
    }
    if (row.protected) conflict(row.id, 'protected')
    if (change.expected !== row.revision) conflict(row.id, 'stale')
  }
  const { data, error } = await getDb().rpc('save_attendance_day_v1', {
    p_company: allowed.companyId, p_warehouses: allowed.warehouses, p_date: date, p_changes: changes,
  })
  if (error) {
    if (error.code === 'PT409' && changes.some(c => c.employee_id === error.details)
      && Object.hasOwn(reasons, error.message)) {
      conflict(error.details, error.message as keyof typeof reasons)
    }
    throw new Error(unavailable)
  }
  if (!Array.isArray(data) || data.length !== changes.length) throw new Error(unavailable)
  return { saved: changes.length, date, records: data }
}

export async function saveAttendanceDay(req: FastifyRequest, reply: FastifyReply) {
  const parsed = batch.safeParse(req.body)
  if (!parsed.success) {
    const body = req.body as { marks?: unknown; changes?: unknown[] } | null
    if (body?.marks !== undefined || (Array.isArray(body?.changes) && body.changes.some(c =>
      c && typeof c === 'object' && !('expected' in c)))) {
      return reply.code(428).send({ error: refresh })
    }
    return reply.code(400).send({ error: 'Invalid attendance date or changes.' })
  }
  const { date, warehouse_id, changes } = parsed.data
  if (new Set(changes.map(c => c.employee_id)).size !== changes.length) {
    return reply.code(400).send({ error: 'Only one change per employee and date is allowed.' })
  }
  try {
    const allowed = await access(req, reply, warehouse_id)
    if (!allowed) return
    const result = await applyAttendanceDayChanges(allowed, date, changes)
    const actor = adminActor(req)
    await writeAuditLog({
      companyId: allowed.companyId,
      category: 'attendance',
      action: 'day_save',
      actorUserId: actor.actorUserId,
      actorLabel: actor.actorLabel,
      metadata: {
        date,
        saved: result.saved,
        ops: changes.map(c => ({ employee_id: c.employee_id, op: c.op, status: c.op === 'set' ? c.status : null })),
      },
    }).catch(() => undefined)
    return result
  } catch (e) {
    const err = e as { statusCode?: number; message?: string; reason?: string; details?: string; code?: string }
    if (err.statusCode === 403) return reply.code(403).send({ error: err.message })
    if (err.statusCode === 400) return reply.code(400).send({ error: err.message })
    if (err.code === 'PT409' && err.details && err.reason) {
      return reply.code(409).send({
        error: err.message,
        employee_id: err.details,
        date,
        reason: err.reason,
      })
    }
    return reply.code(503).send({ error: unavailable })
  }
}
