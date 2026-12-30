import Fastify from 'fastify'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { getDb } from '../db/supabase.js'
import { advanceRoutes } from './advances.js'

vi.mock('../db/supabase.js', () => ({ getDb: vi.fn() }))
vi.mock('../services/payroll-guard.js', () => ({
  loadPayrollMonthRow: vi.fn(async () => null),
}))
vi.mock('../services/audit-log.js', () => ({
  adminActor: () => ({}),
  writeAuditLog: vi.fn(async () => undefined),
}))
vi.mock('../lib/warehouse-scope.js', () => ({
  assertEmployeeWarehouseAccess: vi.fn(async () => ({
    ok: true,
    company_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  })),
  applyAdminCompanyEq: (q: unknown) => q,
}))

const company = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const employee = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const advanceId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const opKey = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const opKey2 = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'

type Op = {
  workflow: string
  operation_key: string
  fingerprint: string
  status: string
  result: Record<string, unknown> | null
}

let advances: Array<Record<string, unknown>>
let ops: Op[]
let app: ReturnType<typeof Fastify>

function from(table: string) {
  const q: { eq: Record<string, unknown> } = { eq: {} }
  const query = {
    select: () => query,
    order: () => query,
    eq: (key: string, value: unknown) => { q.eq[key] = value; return query },
    maybeSingle: async () => {
      if (table === 'employees') {
        return { data: { warehouse_id: 'site', company_id: company }, error: null }
      }
      if (table === 'advance_payments') {
        return { data: advances.find(row => row.id === q.eq.id) ?? null, error: null }
      }
      return { data: null, error: null }
    },
    then: (resolve: (v: unknown) => void) => {
      if (table === 'advance_payments') resolve({ data: advances, error: null })
      else resolve({ data: [], error: null })
    },
  }
  return query
}

function rpc(name: string, params: Record<string, unknown>) {
  if (name === 'create_advance_payment_idempotent_v1') {
    const existing = ops.find(op => op.workflow === 'advance_create' && op.operation_key === params.p_operation_key)
    if (existing) {
      if (existing.fingerprint !== params.p_fingerprint) {
        return { data: null, error: { code: 'PT409', message: 'Operation identifier was reused with different input' } }
      }
      return { data: existing.result, error: null }
    }
    const advance = {
      id: advanceId,
      company_id: params.p_company_id,
      employee_id: params.p_employee_id,
      amount: params.p_amount,
      date: params.p_date,
      description: params.p_description,
      deduct_month: params.p_deduct_month,
      deduct_year: params.p_deduct_year,
    }
    advances.push(advance)
    const result = { advance }
    ops.push({
      workflow: 'advance_create',
      operation_key: String(params.p_operation_key),
      fingerprint: String(params.p_fingerprint),
      status: 'completed',
      result,
    })
    return { data: result, error: null }
  }
  return { data: null, error: { message: `unknown rpc ${name}` } }
}

beforeEach(async () => {
  advances = []
  ops = []
  vi.mocked(getDb).mockReturnValue({ from, rpc } as unknown as ReturnType<typeof getDb>)
  app = Fastify()
  app.decorate('authenticateAdmin', async (req: { admin?: unknown }) => {
    req.admin = {
      company_id: company,
      is_super_admin: false,
      warehouse_ids: ['site'],
      permissions: ['salary:edit', 'salary:view'],
    }
  })
  app.decorate('requirePermission', () => async () => undefined)
  await app.register(advanceRoutes)
})

afterAll(async () => {
  await app?.close()
})

describe('advance operation idempotency', () => {
  const payload = {
    employee_id: employee,
    amount: 1000,
    date: '2026-12-30',
    deduct_month: 12,
    deduct_year: 2026,
    operation_key: opKey,
  }

  it('returns the existing advance when the same create operation is retried', async () => {
    const first = await app.inject({ method: 'POST', url: '/api/admin/advances', payload })
    const second = await app.inject({ method: 'POST', url: '/api/admin/advances', payload })
    expect(first.statusCode).toBe(200)
    expect(second.statusCode).toBe(200)
    expect(first.json().advance.id).toBe(second.json().advance.id)
    expect(advances).toHaveLength(1)
  })

  it('rejects conflicting reuse of an advance operation identifier', async () => {
    await app.inject({ method: 'POST', url: '/api/admin/advances', payload })
    const conflict = await app.inject({
      method: 'POST',
      url: '/api/admin/advances',
      payload: { ...payload, amount: 2000 },
    })
    expect(conflict.statusCode).toBe(409)
    expect(advances).toHaveLength(1)
  })

  it('creates two advances for two legitimate operation identifiers', async () => {
    const first = await app.inject({ method: 'POST', url: '/api/admin/advances', payload })
    const second = await app.inject({
      method: 'POST',
      url: '/api/admin/advances',
      payload: { ...payload, operation_key: opKey2 },
    })
    expect(first.statusCode).toBe(200)
    expect(second.statusCode).toBe(200)
    expect(advances).toHaveLength(2)
  })
})