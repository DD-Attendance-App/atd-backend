import type { FastifyPluginAsync } from 'fastify'
import multipart from '@fastify/multipart'
import ExcelJS from 'exceljs'
import { z } from 'zod'
import { env } from '../config.js'
import { getDb } from '../db/supabase.js'
import {
  addSheetHeader,
  autoWidth,
  styleDataRow,
  styleHeaderRow,
  workbookBuffer,
} from '../lib/excel-style.js'
import {
  createAuthorizedProofUrl,
  expenseProofStorageRef,
  extractExpenseProofPath,
  readMultipartFile,
  storagePathAllowedForCompany,
  uploadExpenseProof,
} from '../lib/expense-proofs.js'
import {
  applyAdminCompanyEq,
  assertTripWarehouseAccess,
  assertWarehouseAccess,
  resolveWarehouseFilter,
} from '../lib/warehouse-scope.js'
import {
  beginExpenseProof,
  completeExpenseProof,
  createExpenseFundIdempotent,
  createExpenseTripIdempotent,
  expenseOperationHttpError,
  fundEntryFingerprint,
  listRecoverableExpenseOperations,
  proofUploadFingerprint,
  requireOperationKey,
  tripCreateFingerprint,
} from '../lib/expense-operations.js'

const tripSchema = z.object({
  employee_id: z.string().uuid(),
  category: z.enum(['trip', 'qc', 'loading', 'other']).optional(),
  title: z.string().min(1),
  location: z.string().optional().nullable(),
  start_date: z.string().min(8),
  end_date: z.string().optional().nullable(),
  notes: z.string().optional().nullable(),
  created_by_name: z.string().optional().nullable(),
  operation_key: z.string().uuid(),
  expects_fund: z.boolean().optional(),
})

const fundSchema = z.object({
  amount: z.number().positive(),
  given_date: z.string().optional(),
  given_by: z.string().min(1),
  notes: z.string().optional().nullable(),
  payment_method: z.enum(['cash', 'upi', 'online']).optional(),
  proof_url: z.string().min(1).optional().nullable(),
  proof_name: z.string().optional().nullable(),
  operation_key: z.string().uuid(),
  parent_key: z.string().uuid().optional().nullable(),
})

const lineSchema = z.object({
  spend_date: z.string().min(8),
  amount: z.number().positive(),
  category: z.enum(['travel', 'food', 'lodging', 'material', 'labour', 'misc']).optional(),
  description: z.string().min(1),
  receipt_ref: z.string().optional().nullable(),
  payment_method: z.enum(['cash', 'upi', 'online', 'other']).optional().nullable(),
  proof_url: z.string().min(1).optional().nullable(),
  proof_name: z.string().optional().nullable(),
  spend_location: z.string().optional().nullable(),
  notes: z.string().optional().nullable(),
})

const LINE_CATEGORIES = new Set(['travel', 'food', 'lodging', 'material', 'labour', 'misc'])

function persistProofRef(proofUrl: string | null | undefined, companyId: string | null): string | null {
  if (!proofUrl) return null
  const path = extractExpenseProofPath(proofUrl)
  if (!path) {
    if (env.TENANT_MODE) throw new Error('Proof must be an uploaded company expense file.')
    return proofUrl
  }
  if (companyId && !storagePathAllowedForCompany(path, companyId)) {
    throw new Error('Forbidden — storage object outside company scope')
  }
  return expenseProofStorageRef(path)
}

async function resignProofRows<T extends { proof_url?: string | null }>(
  rows: T[],
  companyId: string | null,
): Promise<T[]> {
  if (!companyId) return rows
  return Promise.all(rows.map(async (row) => {
    const path = extractExpenseProofPath(row.proof_url)
    if (!path) return row
    try {
      return { ...row, proof_url: await createAuthorizedProofUrl({ path, companyId }) }
    } catch {
      return { ...row, proof_url: null }
    }
  }))
}

async function tripTotals(tripId: string) {
  const db = getDb()
  const [{ data: funds }, { data: lines }] = await Promise.all([
    db.from('expense_funds').select('amount').eq('trip_id', tripId),
    db.from('expense_lines').select('amount').eq('trip_id', tripId),
  ])
  const given = (funds ?? []).reduce((s, r) => s + Number(r.amount), 0)
  const spent = (lines ?? []).reduce((s, r) => s + Number(r.amount), 0)
  return { given, spent, balance: Math.round((given - spent) * 100) / 100 }
}

function withTotals<T extends { id: string }>(
  trips: T[],
  totalsMap: Record<string, { given: number; spent: number; balance: number }>,
) {
  return trips.map(t => ({ ...t, totals: totalsMap[t.id] ?? { given: 0, spent: 0, balance: 0 } }))
}

function excelCellText(v: unknown): string {
  if (v == null) return ''
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return String(v).trim()
  if (v instanceof Date) return v.toISOString().slice(0, 10)
  if (typeof v === 'object' && v && 'text' in v) return String((v as { text: string }).text).trim()
  if (typeof v === 'object' && v && 'result' in v) return excelCellText((v as { result: unknown }).result)
  return String(v).trim()
}

function excelDate(v: unknown): string | null {
  if (v instanceof Date && !Number.isNaN(v.getTime())) return v.toISOString().slice(0, 10)
  const s = excelCellText(v)
  if (!s) return null
  // dd/mm/yyyy or dd-mm-yyyy
  const m = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})$/)
  if (m) {
    const d = `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`
    return d
  }
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10)
  const n = Number(s)
  if (Number.isFinite(n) && n > 20000) {
    // Excel serial date
    const epoch = new Date(Date.UTC(1899, 11, 30))
    epoch.setUTCDate(epoch.getUTCDate() + Math.floor(n))
    return epoch.toISOString().slice(0, 10)
  }
  return null
}

async function assertEmpOwnsOpenTrip(empId: string, tripId: string) {
  let { data: trip, error } = await getDb()
    .from('expense_trips')
    .select('id, status, employee_id, company_id')
    .eq('id', tripId)
    .eq('employee_id', empId)
    .maybeSingle()
  if (error && /column .*company_id/i.test(error.message)) {
    const retry = await getDb()
      .from('expense_trips')
      .select('id, status, employee_id')
      .eq('id', tripId)
      .eq('employee_id', empId)
      .maybeSingle()
    trip = retry.data as typeof trip
  }
  if (!trip) return { ok: false as const, error: 'Not found', code: 404 }
  if (trip.status !== 'open') return { ok: false as const, error: 'Trip is not open for edits', code: 400 }
  return {
    ok: true as const,
    trip,
    company_id: (trip as { company_id?: string | null }).company_id ?? null,
  }
}

export const expenseRoutes: FastifyPluginAsync = async (app) => {
  await app.register(multipart, {
    limits: { fileSize: 10 * 1024 * 1024, files: 1 },
  })

  // ── Admin ────────────────────────────────────────────────
  app.get('/api/admin/expenses', {
    preHandler: [app.authenticateAdmin, app.requirePermission('salary:view')],
  }, async (req, reply) => {
    const q = req.query as { employee_id?: string; status?: string; category?: string; warehouse_id?: string }
    const scope = resolveWarehouseFilter(req.admin!, q.warehouse_id, reply)
    if (!scope.ok) return

    const admin = req.admin!

    const buildListQuery = (withCompany: boolean) => {
      let query = getDb()
        .from('expense_trips')
        .select('*, employees!inner(id, emp_code, name, warehouse_id)')
        .order('start_date', { ascending: false })
      if (q.employee_id) query = query.eq('employee_id', q.employee_id)
      if (q.status) query = query.eq('status', q.status)
      if (scope.filterIds?.length === 1) query = query.eq('employees.warehouse_id', scope.filterIds[0])
      else if (scope.filterIds && scope.filterIds.length > 1) {
        query = query.in('employees.warehouse_id', scope.filterIds)
      }
      if (withCompany) query = applyAdminCompanyEq(query, admin)
      if (q.category) query = query.eq('category', q.category)
      return query
    }

    let { data, error } = await buildListQuery(true)
    if (error && /column .*company_id/i.test(error.message)) {
      ;({ data, error } = await buildListQuery(false))
    }
    if (error) return reply.code(500).send({ error: error.message })

    const trips = data ?? []
    const totalsMap: Record<string, { given: number; spent: number; balance: number }> = {}
    await Promise.all(trips.map(async t => {
      totalsMap[t.id] = await tripTotals(t.id)
    }))

    return { trips: withTotals(trips, totalsMap) }
  })

  app.get('/api/admin/expenses/operations', {
    preHandler: [app.authenticateAdmin, app.requirePermission('salary:view')],
  }, async (req, reply) => {
    const companyId = req.admin?.company_id
    if (!companyId) return reply.code(403).send({ error: 'Company access required' })
    const listed = await listRecoverableExpenseOperations(companyId)
    if (listed.error) {
      const mapped = expenseOperationHttpError(listed.error)
      if (mapped) return reply.code(mapped.status).send(mapped.body)
      return reply.code(500).send({ error: listed.error.message })
    }
    return { operations: listed.data ?? [] }
  })

  app.get('/api/admin/expenses/:id', {
    preHandler: [app.authenticateAdmin, app.requirePermission('salary:view')],
  }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const access = await assertTripWarehouseAccess(req, reply, id)
    if (!access.ok) return
    const db = getDb()
    const { data: trip, error } = await db
      .from('expense_trips')
      .select('*, employees(id, emp_code, name)')
      .eq('id', id)
      .maybeSingle()
    if (error) return reply.code(500).send({ error: error.message })
    if (!trip) return reply.code(404).send({ error: 'Trip not found' })

    const [{ data: funds }, { data: lines }] = await Promise.all([
      db.from('expense_funds').select('*').eq('trip_id', id).order('given_date', { ascending: false }),
      db.from('expense_lines').select('*').eq('trip_id', id).order('spend_date', { ascending: false }),
    ])
    const totals = await tripTotals(id)
    const companyId = access.company_id ?? req.admin?.company_id ?? null
    return {
      trip,
      funds: await resignProofRows(funds ?? [], companyId),
      lines: await resignProofRows(lines ?? [], companyId),
      totals,
    }
  })

  app.post('/api/admin/expenses', {
    preHandler: [app.authenticateAdmin, app.requirePermission('salary:edit')],
  }, async (req, reply) => {
    const parsed = tripSchema.safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: 'Check the submitted values.' })
    const body = parsed.data

    const { data: emp } = await getDb()
      .from('employees')
      .select('warehouse_id, company_id')
      .eq('id', body.employee_id)
      .maybeSingle()
    if (!assertWarehouseAccess(req, reply, emp?.warehouse_id ?? null)) return

    const companyId = req.admin?.company_id ?? emp?.company_id ?? null
    if (!companyId) return reply.code(403).send({ error: 'Company access required' })
    if (emp?.company_id && emp.company_id !== companyId) {
      return reply.code(403).send({ error: 'Employee is outside company scope' })
    }

    let operationKey: string
    try {
      operationKey = requireOperationKey(body.operation_key)
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : 'A valid operation identifier is required.' })
    }

    const fingerprint = tripCreateFingerprint({
      employee_id: body.employee_id,
      category: body.category ?? 'trip',
      title: body.title,
      location: body.location ?? null,
      start_date: body.start_date,
      end_date: body.end_date ?? null,
      notes: body.notes ?? null,
      created_by_name: body.created_by_name ?? null,
      expects_fund: Boolean(body.expects_fund),
    })
    const created = await createExpenseTripIdempotent({
      companyId,
      operationKey,
      fingerprint,
      employeeId: body.employee_id,
      category: body.category ?? 'trip',
      title: body.title.trim(),
      location: body.location ?? null,
      startDate: body.start_date,
      endDate: body.end_date ?? null,
      notes: body.notes ?? null,
      createdByName: body.created_by_name ?? null,
      expectsFund: Boolean(body.expects_fund),
    })
    if (created.error || !created.data) {
      const mapped = expenseOperationHttpError(created.error)
      if (mapped) return reply.code(mapped.status).send(mapped.body)
      return reply.code(400).send({ error: created.error?.message ?? 'Trip could not be created' })
    }
    const payload = created.data as { trip?: unknown }
    return { trip: payload.trip ?? created.data }
  })

  app.patch('/api/admin/expenses/:id', {
    preHandler: [app.authenticateAdmin, app.requirePermission('salary:edit')],
  }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const access = await assertTripWarehouseAccess(req, reply, id)
    if (!access.ok) return
    const schema = tripSchema.partial().extend({
      status: z.enum(['open', 'settled', 'cancelled']).optional(),
      employee_id: z.string().uuid().optional(),
    }).omit({ employee_id: true })
    const parsed = schema.safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: 'Check the submitted values.' })

    const { data, error } = await getDb()
      .from('expense_trips')
      .update({ ...parsed.data, updated_at: new Date().toISOString() })
      .eq('id', id)
      .select('*')
      .single()
    if (error) return reply.code(400).send({ error: error.message })
    return { trip: data }
  })

  /** Upload payment / slip proof for a trip */
  app.post('/api/admin/expenses/:id/proofs', {
    preHandler: [app.authenticateAdmin, app.requirePermission('salary:edit')],
  }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const access = await assertTripWarehouseAccess(req, reply, id)
    if (!access.ok) return
    if (access.trip.status !== 'open') {
      return reply.code(400).send({ error: 'Trip is not open for edits' })
    }
    const query = req.query as { kind?: string; operation_key?: string; parent_key?: string }
    const kind = query.kind === 'line' ? 'line' : 'fund'
    const file = await req.file()
    if (!file) return reply.code(400).send({ error: 'File required' })
    const companyId = access.company_id ?? req.admin?.company_id ?? null
    if (!companyId) return reply.code(403).send({ error: 'Company access required' })
    let operationKey: string
    try {
      operationKey = requireOperationKey(query.operation_key)
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : 'A valid operation identifier is required.' })
    }
    let parentKey: string | null = null
    if (query.parent_key) {
      try {
        parentKey = requireOperationKey(query.parent_key)
      } catch {
        return reply.code(400).send({ error: 'A valid parent operation identifier is required.' })
      }
    }
    try {
      const part = await readMultipartFile(file)
      const fingerprint = proofUploadFingerprint({
        trip_id: id,
        kind,
        filename: part.filename,
        buffer: part.buffer,
      })
      const begun = await beginExpenseProof({
        companyId,
        operationKey,
        fingerprint,
        tripId: id,
        parentKey,
      })
      if (begun.error) {
        const mapped = expenseOperationHttpError(begun.error)
        if (mapped) return reply.code(mapped.status).send(mapped.body)
        return reply.code(400).send({ error: begun.error.message })
      }
      const begunData = begun.data as { status?: string; result?: Record<string, unknown> } | null
      if (begunData?.status === 'completed' && begunData.result) {
        return begunData.result
      }
      const uploaded = await uploadExpenseProof({
        tripId: id,
        kind,
        filename: part.filename,
        mime: part.mime,
        buffer: part.buffer,
        companyId,
        operationKey,
      })
      const completed = await completeExpenseProof({
        companyId,
        operationKey,
        fingerprint,
        result: uploaded,
      })
      if (completed.error || !completed.data) {
        const mapped = expenseOperationHttpError(completed.error)
        if (mapped) return reply.code(mapped.status).send(mapped.body)
        return reply.code(400).send({ error: completed.error?.message ?? 'Proof upload could not be recorded' })
      }
      return completed.data
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : 'Upload failed' })
    }
  })

  app.post('/api/admin/expenses/:id/funds', {
    preHandler: [app.authenticateAdmin, app.requirePermission('salary:edit')],
  }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const access = await assertTripWarehouseAccess(req, reply, id)
    if (!access.ok) return
    if (access.trip.status !== 'open') {
      return reply.code(400).send({ error: 'Trip is not open — reopen to add given cash' })
    }
    const parsed = fundSchema.safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: 'Check the submitted values.' })
    const method = parsed.data.payment_method ?? 'cash'
    if ((method === 'upi' || method === 'online') && !parsed.data.proof_url) {
      return reply.code(400).send({ error: 'Payment screenshot required for UPI / online' })
    }
    let proofUrl: string | null
    try {
      proofUrl = persistProofRef(parsed.data.proof_url, access.company_id ?? req.admin?.company_id ?? null)
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : 'Invalid proof' })
    }
    const companyId = access.company_id ?? req.admin?.company_id ?? null
    if (!companyId) return reply.code(403).send({ error: 'Company access required' })
    let operationKey: string
    try {
      operationKey = requireOperationKey(parsed.data.operation_key)
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : 'A valid operation identifier is required.' })
    }
    const givenDate = parsed.data.given_date ?? new Date().toISOString().slice(0, 10)
    const fingerprint = fundEntryFingerprint({
      trip_id: id,
      amount: parsed.data.amount,
      given_date: givenDate,
      given_by: parsed.data.given_by,
      notes: parsed.data.notes ?? null,
      payment_method: method,
      proof_url: proofUrl,
      proof_name: parsed.data.proof_name ?? null,
    })
    const created = await createExpenseFundIdempotent({
      companyId,
      operationKey,
      fingerprint,
      tripId: id,
      amount: parsed.data.amount,
      givenDate,
      givenBy: parsed.data.given_by.trim(),
      notes: parsed.data.notes ?? null,
      paymentMethod: method,
      proofUrl,
      proofName: parsed.data.proof_name ?? null,
      parentKey: parsed.data.parent_key ?? null,
    })
    if (created.error || !created.data) {
      const mapped = expenseOperationHttpError(created.error)
      if (mapped) return reply.code(mapped.status).send(mapped.body)
      return reply.code(400).send({ error: created.error?.message ?? 'Fund entry could not be saved' })
    }
    const payload = created.data as { fund?: unknown }
    return { fund: payload.fund ?? created.data, totals: await tripTotals(id) }
  })

  app.delete('/api/admin/expenses/:id/funds/:fundId', {
    preHandler: [app.authenticateAdmin, app.requirePermission('salary:edit')],
  }, async (req, reply) => {
    const { id, fundId } = req.params as { id: string; fundId: string }
    const access = await assertTripWarehouseAccess(req, reply, id)
    if (!access.ok) return
    if (access.trip.status !== 'open') {
      return reply.code(400).send({ error: 'Trip is not open — reopen to delete given entries' })
    }
    const { data: fund } = await getDb()
      .from('expense_funds')
      .select('id, trip_id')
      .eq('id', fundId)
      .eq('trip_id', id)
      .maybeSingle()
    if (!fund) return reply.code(404).send({ error: 'Given entry not found' })
    const { error } = await getDb().from('expense_funds').delete().eq('id', fundId).eq('trip_id', id)
    if (error) return reply.code(400).send({ error: error.message })
    return { ok: true, totals: await tripTotals(id) }
  })

  // Legacy path (keep working)
  app.delete('/api/admin/expenses/funds/:fundId', {
    preHandler: [app.authenticateAdmin, app.requirePermission('salary:edit')],
  }, async (req, reply) => {
    const { fundId } = req.params as { fundId: string }
    const { data: fund } = await getDb().from('expense_funds').select('trip_id').eq('id', fundId).maybeSingle()
    if (!fund) return reply.code(404).send({ error: 'Given entry not found' })
    const access = await assertTripWarehouseAccess(req, reply, fund.trip_id)
    if (!access.ok) return
    if (access.trip.status !== 'open') {
      return reply.code(400).send({ error: 'Trip is not open' })
    }
    const { error } = await getDb().from('expense_funds').delete().eq('id', fundId)
    if (error) return reply.code(400).send({ error: error.message })
    return { ok: true, totals: await tripTotals(fund.trip_id) }
  })

  app.post('/api/admin/expenses/:id/lines', {
    preHandler: [app.authenticateAdmin, app.requirePermission('salary:edit')],
  }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const access = await assertTripWarehouseAccess(req, reply, id)
    if (!access.ok) return
    if (access.trip.status !== 'open') {
      return reply.code(400).send({ error: 'Trip is not open — reopen to add expenses' })
    }
    const parsed = lineSchema.safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: 'Check the submitted values.' })
    let proofUrl: string | null
    try {
      proofUrl = persistProofRef(parsed.data.proof_url, access.company_id ?? req.admin?.company_id ?? null)
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : 'Invalid proof' })
    }
    const row = {
      trip_id: id,
      spend_date: parsed.data.spend_date,
      amount: parsed.data.amount,
      category: parsed.data.category ?? 'misc',
      description: parsed.data.description.trim(),
      receipt_ref: parsed.data.receipt_ref ?? null,
      payment_method: parsed.data.payment_method ?? null,
      proof_url: proofUrl,
      proof_name: parsed.data.proof_name ?? null,
      spend_location: parsed.data.spend_location ?? null,
      notes: parsed.data.notes ?? null,
    }
    const { data, error } = await getDb().from('expense_lines').insert(row).select('*').single()
    if (error) {
      if (/column .* does not exist/i.test(error.message)) {
        const retry = await getDb()
          .from('expense_lines')
          .insert({
            trip_id: id,
            spend_date: row.spend_date,
            amount: row.amount,
            category: row.category,
            description: row.description,
            receipt_ref: row.receipt_ref,
          })
          .select('*')
          .single()
        if (retry.error) return reply.code(400).send({ error: retry.error.message })
        return {
          line: retry.data,
          totals: await tripTotals(id),
          warning: 'Run migrations/v5-expense-payment-proofs.sql for proofs',
        }
      }
      return reply.code(400).send({ error: error.message })
    }
    return { line: data, totals: await tripTotals(id) }
  })

  app.delete('/api/admin/expenses/:id/lines/:lineId', {
    preHandler: [app.authenticateAdmin, app.requirePermission('salary:edit')],
  }, async (req, reply) => {
    const { id, lineId } = req.params as { id: string; lineId: string }
    const access = await assertTripWarehouseAccess(req, reply, id)
    if (!access.ok) return
    if (access.trip.status !== 'open') {
      return reply.code(400).send({ error: 'Trip is not open' })
    }
    const { data: line } = await getDb()
      .from('expense_lines')
      .select('id, trip_id')
      .eq('id', lineId)
      .eq('trip_id', id)
      .maybeSingle()
    if (!line) return reply.code(404).send({ error: 'Expense line not found' })
    const { error } = await getDb().from('expense_lines').delete().eq('id', lineId).eq('trip_id', id)
    if (error) return reply.code(400).send({ error: error.message })
    return { ok: true, totals: await tripTotals(id) }
  })

  app.delete('/api/admin/expenses/lines/:lineId', {
    preHandler: [app.authenticateAdmin, app.requirePermission('salary:edit')],
  }, async (req, reply) => {
    const { lineId } = req.params as { lineId: string }
    const { data: line } = await getDb().from('expense_lines').select('trip_id').eq('id', lineId).maybeSingle()
    if (!line) return reply.code(404).send({ error: 'Expense line not found' })
    const access = await assertTripWarehouseAccess(req, reply, line.trip_id)
    if (!access.ok) return
    if (access.trip.status !== 'open') {
      return reply.code(400).send({ error: 'Trip is not open' })
    }
    const { error } = await getDb().from('expense_lines').delete().eq('id', lineId)
    if (error) return reply.code(400).send({ error: error.message })
    return { ok: true, totals: await tripTotals(line.trip_id) }
  })

  /** Download Excel template for bulk daily expenses */
  app.get('/api/admin/expenses/:id/lines/template', {
    preHandler: [app.authenticateAdmin, app.requirePermission('salary:view')],
  }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const access = await assertTripWarehouseAccess(req, reply, id)
    if (!access.ok) return
    const { data: trip } = await getDb()
      .from('expense_trips')
      .select('title, employees(emp_code, name)')
      .eq('id', id)
      .maybeSingle()
    if (!trip) return reply.code(404).send({ error: 'Trip not found' })

    const emp = trip.employees as { emp_code?: string; name?: string } | { emp_code?: string; name?: string }[] | null
    const one = Array.isArray(emp) ? emp[0] : emp
    const subtitle = `${one?.emp_code ?? ''} ${one?.name ?? ''} · ${trip.title}`.trim()

    const wb = new ExcelJS.Workbook()
    wb.creator = 'DDW Attendance'
    const ws = wb.addWorksheet('Daily expenses')
    addSheetHeader(ws, 'Bulk daily expenses upload', subtitle, 7)
    const headers = ['spend_date', 'amount', 'category', 'description', 'spend_location', 'payment_method', 'receipt_ref']
    const headerRow = ws.getRow(4)
    headers.forEach((h, i) => { headerRow.getCell(i + 1).value = h })
    styleHeaderRow(headerRow)

    const sample = ws.getRow(5)
    ;[
      new Date().toISOString().slice(0, 10),
      250,
      'food',
      'Lunch at site',
      'Hyderabad',
      'cash',
      '',
    ].forEach((v, i) => { sample.getCell(i + 1).value = v })
    styleDataRow(sample, false)

    const help = wb.addWorksheet('Instructions')
    help.getCell('A1').value = 'Fill the Daily expenses sheet and upload via Bulk Excel on the trip page.'
    help.getCell('A3').value = 'spend_date: YYYY-MM-DD or DD/MM/YYYY'
    help.getCell('A4').value = 'category: travel | food | lodging | material | labour | misc'
    help.getCell('A5').value = 'payment_method (optional): cash | upi | online | other'
    help.getCell('A6').value = 'Proof images cannot go in Excel — add slips in the app after upload.'

    autoWidth(ws, 12, 36)
    const buf = await workbookBuffer(wb)
    reply.header('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    reply.header('Content-Disposition', `attachment; filename="expense_lines_${id.slice(0, 8)}.xlsx"`)
    return reply.send(buf)
  })

  /** Bulk upload employee daily expenses from Excel */
  app.post('/api/admin/expenses/:id/lines/bulk', {
    preHandler: [app.authenticateAdmin, app.requirePermission('salary:edit')],
  }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const access = await assertTripWarehouseAccess(req, reply, id)
    if (!access.ok) return
    if (access.trip.status !== 'open') {
      return reply.code(400).send({ error: 'Trip is not open — reopen for bulk upload' })
    }

    const file = await req.file()
    if (!file) return reply.code(400).send({ error: 'Excel file required (.xlsx)' })
    const part = await readMultipartFile(file)
    if (!/\.xlsx$/i.test(part.filename) && !part.mime.includes('spreadsheet') && !part.mime.includes('excel')) {
      // still try parse — many browsers send octet-stream
    }

    const wb = new ExcelJS.Workbook()
    try {
      // exceljs Buffer typings clash with Node 22 Buffer generics
      await wb.xlsx.load(part.buffer as unknown as ExcelJS.Buffer)
    } catch {
      return reply.code(400).send({ error: 'Invalid Excel file' })
    }

    const ws = wb.worksheets[0]
    if (!ws) return reply.code(400).send({ error: 'Empty workbook' })

    // Find header row (look for spend_date / amount)
    let headerRowIdx = 1
    const colMap: Record<string, number> = {}
    for (let r = 1; r <= Math.min(10, ws.rowCount); r++) {
      const row = ws.getRow(r)
      const labels: string[] = []
      row.eachCell({ includeEmpty: false }, (cell, col) => {
        labels.push(`${col}:${excelCellText(cell.value).toLowerCase()}`)
      })
      const joined = labels.map(l => l.split(':')[1]).join('|')
      if (joined.includes('spend_date') || (joined.includes('amount') && joined.includes('description'))) {
        headerRowIdx = r
        row.eachCell({ includeEmpty: false }, (cell, col) => {
          const key = excelCellText(cell.value).toLowerCase().replace(/\s+/g, '_')
          colMap[key] = col
        })
        break
      }
    }

    if (!colMap.amount || !colMap.description) {
      return reply.code(400).send({
        error: 'Header row must include amount and description (download the template)',
      })
    }

    const rows: Array<Record<string, unknown>> = []
    const errors: string[] = []

    for (let r = headerRowIdx + 1; r <= ws.rowCount; r++) {
      const row = ws.getRow(r)
      const amountRaw = excelCellText(row.getCell(colMap.amount).value)
      const description = excelCellText(row.getCell(colMap.description).value)
      if (!amountRaw && !description) continue

      const amount = Number(String(amountRaw).replace(/[,₹\s]/g, ''))
      if (!Number.isFinite(amount) || amount <= 0) {
        errors.push(`Row ${r}: invalid amount`)
        continue
      }
      if (!description) {
        errors.push(`Row ${r}: description required`)
        continue
      }

      const dateCol = colMap.spend_date || colMap.date
      const spend_date = dateCol
        ? excelDate(row.getCell(dateCol).value)
        : new Date().toISOString().slice(0, 10)
      if (!spend_date) {
        errors.push(`Row ${r}: invalid spend_date`)
        continue
      }

      let category = (colMap.category
        ? excelCellText(row.getCell(colMap.category).value).toLowerCase()
        : 'misc') || 'misc'
      if (!LINE_CATEGORIES.has(category)) category = 'misc'

      const payment_method = colMap.payment_method
        ? excelCellText(row.getCell(colMap.payment_method).value).toLowerCase() || null
        : null
      const spend_location = colMap.spend_location || colMap.location
        ? excelCellText(row.getCell(colMap.spend_location || colMap.location).value) || null
        : null
      const receipt_ref = colMap.receipt_ref
        ? excelCellText(row.getCell(colMap.receipt_ref).value) || null
        : null

      rows.push({
        trip_id: id,
        spend_date,
        amount,
        category,
        description,
        receipt_ref,
        payment_method: payment_method && ['cash', 'upi', 'online', 'other'].includes(payment_method)
          ? payment_method
          : null,
        spend_location,
      })
    }

    if (rows.length === 0) {
      return reply.code(400).send({ error: 'No valid expense rows found', details: errors })
    }

    const { data, error } = await getDb().from('expense_lines').insert(rows).select('id')
    if (error) {
      // fallback without new columns
      if (/column .* does not exist/i.test(error.message)) {
        const minimal = rows.map(r => ({
          trip_id: r.trip_id,
          spend_date: r.spend_date,
          amount: r.amount,
          category: r.category,
          description: r.description,
          receipt_ref: r.receipt_ref,
        }))
        const retry = await getDb().from('expense_lines').insert(minimal).select('id')
        if (retry.error) return reply.code(400).send({ error: retry.error.message })
        return {
          inserted: retry.data?.length ?? 0,
          skipped_errors: errors,
          totals: await tripTotals(id),
          warning: 'Run migrations/v5-expense-payment-proofs.sql for full columns',
        }
      }
      return reply.code(400).send({ error: error.message })
    }

    return {
      inserted: data?.length ?? rows.length,
      skipped_errors: errors,
      totals: await tripTotals(id),
    }
  })

  // ── Employee portal (own trips) ──────────────────────────
  app.get('/api/employee/expenses', {
    preHandler: [app.authenticateEmployee],
  }, async (req, reply) => {
    const empId = req.employee!.id
    const { data, error } = await getDb()
      .from('expense_trips')
      .select('*')
      .eq('employee_id', empId)
      .order('start_date', { ascending: false })
    if (error) return reply.code(500).send({ error: error.message })

    const trips = data ?? []
    const totalsMap: Record<string, { given: number; spent: number; balance: number }> = {}
    await Promise.all(trips.map(async t => {
      totalsMap[t.id] = await tripTotals(t.id)
    }))
    return { trips: withTotals(trips, totalsMap) }
  })

  app.get('/api/employee/expenses/:id', {
    preHandler: [app.authenticateEmployee],
  }, async (req, reply) => {
    const empId = req.employee!.id
    const { id } = req.params as { id: string }
    const db = getDb()
    const { data: trip, error } = await db
      .from('expense_trips')
      .select('*')
      .eq('id', id)
      .eq('employee_id', empId)
      .maybeSingle()
    if (error) return reply.code(500).send({ error: error.message })
    if (!trip) return reply.code(404).send({ error: 'Not found' })

    const [{ data: funds }, { data: lines }] = await Promise.all([
      db.from('expense_funds').select('*').eq('trip_id', id).order('given_date', { ascending: false }),
      db.from('expense_lines').select('*').eq('trip_id', id).order('spend_date', { ascending: false }),
    ])
    const companyId = (trip as { company_id?: string | null }).company_id ?? req.employee?.company_id ?? null
    return {
      trip,
      funds: await resignProofRows(funds ?? [], companyId),
      lines: await resignProofRows(lines ?? [], companyId),
      totals: await tripTotals(id),
    }
  })

  app.post('/api/employee/expenses/:id/proofs', {
    preHandler: [app.authenticateEmployee],
  }, async (req, reply) => {
    const empId = req.employee!.id
    const { id } = req.params as { id: string }
    const owned = await assertEmpOwnsOpenTrip(empId, id)
    if (!owned.ok) return reply.code(owned.code).send({ error: owned.error })

    const file = await req.file()
    if (!file) return reply.code(400).send({ error: 'File required' })
    try {
      const part = await readMultipartFile(file)
      const uploaded = await uploadExpenseProof({
        tripId: id,
        kind: 'line',
        filename: part.filename,
        mime: part.mime,
        buffer: part.buffer,
        companyId: owned.company_id ?? null,
      })
      return uploaded
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : 'Upload failed' })
    }
  })

  /** Employee logs their daily spend (+ slip / screenshot) */
  app.post('/api/employee/expenses/:id/lines', {
    preHandler: [app.authenticateEmployee],
  }, async (req, reply) => {
    const empId = req.employee!.id
    const { id } = req.params as { id: string }
    const owned = await assertEmpOwnsOpenTrip(empId, id)
    if (!owned.ok) return reply.code(owned.code).send({ error: owned.error })

    const parsed = lineSchema.safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: 'Check the submitted values.' })

    let proofUrl: string | null
    try {
      proofUrl = persistProofRef(parsed.data.proof_url, owned.company_id ?? req.employee?.company_id ?? null)
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : 'Invalid proof' })
    }

    const row = {
      trip_id: id,
      spend_date: parsed.data.spend_date,
      amount: parsed.data.amount,
      category: parsed.data.category ?? 'misc',
      description: parsed.data.description.trim(),
      receipt_ref: parsed.data.receipt_ref ?? null,
      payment_method: parsed.data.payment_method ?? null,
      proof_url: proofUrl,
      proof_name: parsed.data.proof_name ?? null,
      spend_location: parsed.data.spend_location ?? null,
      notes: parsed.data.notes ?? null,
    }

    const { data, error } = await getDb().from('expense_lines').insert(row).select('*').single()
    if (error) {
      if (/column .* does not exist/i.test(error.message)) {
        const retry = await getDb()
          .from('expense_lines')
          .insert({
            trip_id: id,
            spend_date: row.spend_date,
            amount: row.amount,
            category: row.category,
            description: row.description,
            receipt_ref: row.receipt_ref,
          })
          .select('*')
          .single()
        if (retry.error) return reply.code(400).send({ error: retry.error.message })
        return { line: retry.data, totals: await tripTotals(id) }
      }
      return reply.code(400).send({ error: error.message })
    }
    return { line: data, totals: await tripTotals(id) }
  })

  app.delete('/api/employee/expenses/lines/:lineId', {
    preHandler: [app.authenticateEmployee],
  }, async (req, reply) => {
    const empId = req.employee!.id
    const { lineId } = req.params as { lineId: string }
    const { data: line } = await getDb()
      .from('expense_lines')
      .select('id, trip_id, expense_trips!inner(employee_id, status)')
      .eq('id', lineId)
      .maybeSingle()

    if (!line) return reply.code(404).send({ error: 'Not found' })
    const trip = line.expense_trips as unknown as { employee_id: string; status: string } | { employee_id: string; status: string }[]
    const t = Array.isArray(trip) ? trip[0] : trip
    if (!t || t.employee_id !== empId) return reply.code(404).send({ error: 'Not found' })
    if (t.status !== 'open') return reply.code(400).send({ error: 'Trip is not open' })

    const { error } = await getDb().from('expense_lines').delete().eq('id', lineId)
    if (error) return reply.code(400).send({ error: error.message })
    return { ok: true, totals: await tripTotals(line.trip_id) }
  })
}
