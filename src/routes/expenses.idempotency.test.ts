import Fastify from 'fastify'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { getDb } from '../db/supabase.js'
import { expenseRoutes } from './expenses.js'

vi.mock('../db/supabase.js', () => ({ getDb: vi.fn() }))
vi.mock('../lib/expense-proofs.js', async () => {
  const actual = await vi.importActual<typeof import('../lib/expense-proofs.js')>('../lib/expense-proofs.js')
  return {
    ...actual,
    uploadExpenseProof: vi.fn(async (opts: { operationKey?: string | null; filename: string }) => ({
      url: `https://example.test/${opts.operationKey ?? 'once'}`,
      path: `c/co/trip/fund/${opts.operationKey}-${opts.filename}`,
      name: opts.filename,
      storage_ref: `storage://expense-proofs/${opts.operationKey}`,
    })),
  }
})

const company = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const employee = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const tripId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const tripKey = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const fundKey = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const proofKey = 'ffffffff-ffff-4fff-8fff-ffffffffffff'

type Op = {
  workflow: string
  operation_key: string
  fingerprint: string
  status: string
  result: Record<string, unknown> | null
  parent_key?: string | null
  expects_fund?: boolean
}

let trips: Array<Record<string, unknown>>
let funds: Array<Record<string, unknown>>
let ops: Op[]
let uploadCount = 0

function from(table: string) {
  const q: { eq: Record<string, unknown> } = { eq: {} }
  const query = {
    select: () => query,
    eq: (key: string, value: unknown) => { q.eq[key] = value; return query },
    maybeSingle: async () => {
      if (table === 'employees') {
        return { data: { warehouse_id: 'site', company_id: company }, error: null }
      }
      if (table === 'expense_trips') {
        const trip = trips.find(row => row.id === q.eq.id) ?? {
          id: tripId, status: 'open', employee_id: employee, company_id: company,
          employees: { warehouse_id: 'site', company_id: company },
        }
        return { data: trip, error: null }
      }
      return { data: null, error: null }
    },
    then: (resolve: (v: unknown) => void) => {
      if (table === 'expense_funds') resolve({ data: funds.map(row => ({ amount: row.amount })), error: null })
      else if (table === 'expense_lines') resolve({ data: [], error: null })
      else resolve({ data: [], error: null })
    },
  }
  return query
}

function rpc(name: string, params: Record<string, unknown>) {
  if (name === 'create_expense_trip_idempotent_v1') {
    const existing = ops.find(op => op.workflow === 'trip_create' && op.operation_key === params.p_operation_key)
    if (existing) {
      if (existing.fingerprint !== params.p_fingerprint) {
        return { data: null, error: { code: 'PT409', message: 'Operation identifier was reused with different input' } }
      }
      return { data: existing.result, error: null }
    }
    const trip = {
      id: tripId,
      employee_id: params.p_employee_id,
      company_id: company,
      title: params.p_title,
      status: 'open',
    }
    trips.push(trip)
    const result = { trip }
    ops.push({
      workflow: 'trip_create',
      operation_key: String(params.p_operation_key),
      fingerprint: String(params.p_fingerprint),
      status: 'completed',
      result,
      expects_fund: Boolean(params.p_expects_fund),
    })
    return { data: result, error: null }
  }
  if (name === 'create_expense_fund_idempotent_v1') {
    const existing = ops.find(op => op.workflow === 'fund_entry' && op.operation_key === params.p_operation_key)
    if (existing) {
      if (existing.fingerprint !== params.p_fingerprint) {
        return { data: null, error: { code: 'PT409', message: 'Operation identifier was reused with different input' } }
      }
      return { data: existing.result, error: null }
    }
    const fund = {
      id: 'fund-1',
      trip_id: params.p_trip_id,
      amount: params.p_amount,
      given_by: params.p_given_by,
    }
    funds.push(fund)
    const result = { fund }
    ops.push({
      workflow: 'fund_entry',
      operation_key: String(params.p_operation_key),
      fingerprint: String(params.p_fingerprint),
      status: 'completed',
      result,
      parent_key: (params.p_parent_key as string | null) ?? null,
    })
    return { data: result, error: null }
  }
  if (name === 'begin_expense_proof_v1') {
    const existing = ops.find(op => op.workflow === 'proof_upload' && op.operation_key === params.p_operation_key)
    if (existing) {
      if (existing.fingerprint !== params.p_fingerprint) {
        return { data: null, error: { code: 'PT409', message: 'Operation identifier was reused with different input' } }
      }
      return { data: { status: existing.status, result: existing.result }, error: null }
    }
    ops.push({
      workflow: 'proof_upload',
      operation_key: String(params.p_operation_key),
      fingerprint: String(params.p_fingerprint),
      status: 'pending',
      result: null,
    })
    return { data: { status: 'pending', result: null }, error: null }
  }
  if (name === 'complete_expense_proof_v1') {
    const existing = ops.find(op => op.workflow === 'proof_upload' && op.operation_key === params.p_operation_key)
    if (!existing) return { data: null, error: { message: 'Proof operation not found' } }
    if (existing.status === 'completed') return { data: existing.result, error: null }
    existing.status = 'completed'
    existing.result = params.p_result as Record<string, unknown>
    return { data: existing.result, error: null }
  }
  if (name === 'list_recoverable_expense_operations_v1') {
    return { data: ops.filter(op => op.status === 'pending' || (op.workflow === 'trip_create' && op.expects_fund)), error: null }
  }
  return { data: null, error: { message: `unknown rpc ${name}` } }
}

const app = Fastify()
app.decorate('authenticateAdmin', async (req: { admin?: unknown }) => {
  req.admin = {
    id: 'admin', role: 'admin', permissions: ['salary:edit', 'salary:view'], is_super_admin: true,
    company_id: company, company_ids: [company], warehouse_ids: ['site'],
  }
})
app.decorate('authenticateEmployee', async () => {})
app.decorate('requirePermission', () => async () => {})
app.register(expenseRoutes)
afterAll(() => app.close())

beforeEach(async () => {
  trips = []
  funds = []
  ops = []
  uploadCount = 0
  const proofs = await import('../lib/expense-proofs.js')
  vi.mocked(proofs.uploadExpenseProof).mockClear()
  vi.mocked(proofs.uploadExpenseProof).mockImplementation(async (opts) => {
    uploadCount += 1
    return {
      url: `https://example.test/${opts.operationKey ?? 'once'}`,
      path: `c/co/trip/fund/${opts.operationKey}-${opts.filename}`,
      name: opts.filename,
      storage_ref: `storage://expense-proofs/${opts.operationKey}`,
    }
  })
  vi.mocked(getDb).mockReturnValue({ from, rpc } as unknown as ReturnType<typeof getDb>)
})

describe('expense operation idempotency', () => {
  it('returns the existing trip when the same create operation is retried', async () => {
    const payload = {
      employee_id: employee,
      title: 'Site visit',
      start_date: '2026-12-29',
      operation_key: tripKey,
      expects_fund: true,
    }
    const first = await app.inject({ method: 'POST', url: '/api/admin/expenses', payload })
    const second = await app.inject({ method: 'POST', url: '/api/admin/expenses', payload })
    expect(first.statusCode).toBe(200)
    expect(second.statusCode).toBe(200)
    expect(first.json().trip.id).toBe(second.json().trip.id)
    expect(trips).toHaveLength(1)
  })

  it('rejects conflicting reuse of a trip operation identifier', async () => {
    await app.inject({
      method: 'POST',
      url: '/api/admin/expenses',
      payload: { employee_id: employee, title: 'Site visit', start_date: '2026-12-29', operation_key: tripKey },
    })
    const conflict = await app.inject({
      method: 'POST',
      url: '/api/admin/expenses',
      payload: { employee_id: employee, title: 'Different title', start_date: '2026-12-29', operation_key: tripKey },
    })
    expect(conflict.statusCode).toBe(409)
    expect(trips).toHaveLength(1)
  })

  it('creates two trips for two legitimate operation identifiers', async () => {
    const first = await app.inject({
      method: 'POST',
      url: '/api/admin/expenses',
      payload: { employee_id: employee, title: 'Site visit', start_date: '2026-12-29', operation_key: tripKey },
    })
    const second = await app.inject({
      method: 'POST',
      url: '/api/admin/expenses',
      payload: {
        employee_id: employee,
        title: 'Site visit',
        start_date: '2026-12-29',
        operation_key: '11111111-1111-4111-8111-111111111111',
      },
    })
    expect(first.statusCode).toBe(200)
    expect(second.statusCode).toBe(200)
    expect(trips).toHaveLength(2)
  })

  it('returns the existing fund when the same fund operation is retried', async () => {
    trips.push({
      id: tripId, status: 'open', employee_id: employee, company_id: company,
      employees: { warehouse_id: 'site', company_id: company },
    })
    const payload = {
      amount: 500,
      given_by: 'Admin',
      given_date: '2026-12-29',
      payment_method: 'cash',
      operation_key: fundKey,
      parent_key: tripKey,
    }
    const first = await app.inject({ method: 'POST', url: `/api/admin/expenses/${tripId}/funds`, payload })
    const second = await app.inject({ method: 'POST', url: `/api/admin/expenses/${tripId}/funds`, payload })
    expect(first.statusCode).toBe(200)
    expect(second.statusCode).toBe(200)
    expect(first.json().fund.id).toBe(second.json().fund.id)
    expect(funds).toHaveLength(1)
  })

  it('does not upload a completed proof again', async () => {
    trips.push({
      id: tripId, status: 'open', employee_id: employee, company_id: company,
      employees: { warehouse_id: 'site', company_id: company },
    })
    const boundary = '----attivro'
    const body = [
      `--${boundary}`,
      'Content-Disposition: form-data; name="file"; filename="proof.png"',
      'Content-Type: image/png',
      '',
      'png-bytes',
      `--${boundary}--`,
      '',
    ].join('\r\n')
    const url = `/api/admin/expenses/${tripId}/proofs?kind=fund&operation_key=${proofKey}&parent_key=${tripKey}`
    const first = await app.inject({
      method: 'POST',
      url,
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      payload: body,
    })
    const second = await app.inject({
      method: 'POST',
      url,
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      payload: body,
    })
    expect(first.statusCode).toBe(200)
    expect(second.statusCode).toBe(200)
    expect(second.json().storage_ref).toBe(first.json().storage_ref)
    expect(uploadCount).toBe(1)
  })
})
