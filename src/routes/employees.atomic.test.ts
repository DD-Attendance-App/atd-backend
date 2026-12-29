import Fastify from 'fastify'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { getDb } from '../db/supabase.js'
import { employeeRoutes } from './employees.js'

vi.mock('../db/supabase.js', () => ({ getDb: vi.fn() }))
vi.mock('../lib/pin.js', () => ({
  hashPin: async (pin: string) => `hashed:${pin}`,
  isValidPinFormat: () => true,
  normalizePinInput: (pin: unknown) => String(pin),
}))
vi.mock('../services/audit-log.js', () => ({
  adminActor: () => ({ actorUserId: 'admin', actorLabel: 'admin' }),
  writeAuditLog: async () => undefined,
}))

const emp = '10000000-0000-4000-8000-000000000001'
const company = 'A'
type Row = Record<string, unknown>
let employee: Row
let rpcCalls: Array<{ name: string; params: Row }>
let failRpc = false

function from(table: string) {
  const q: { eq: Record<string, unknown> } = { eq: {} }
  let single = false
  const query = {
    select: () => query,
    eq: (key: string, value: unknown) => { q.eq[key] = value; return query },
    maybeSingle: async () => {
      if (table !== 'employees') return { data: null, error: null }
      if (q.eq.id && q.eq.id !== employee.id) return { data: null, error: null }
      return { data: { ...employee }, error: null }
    },
    single: async () => ({ data: employee, error: null }),
    then: (resolve: (v: unknown) => void) => resolve({ data: [employee], error: null }),
  }
  void single
  return query
}

const app = Fastify()
app.decorate('authenticateAdmin', async (req: { admin?: unknown }) => {
  req.admin = {
    id: 'admin', role: 'admin', permissions: ['employees:edit'], is_super_admin: true,
    company_id: company, company_ids: [company], warehouse_ids: ['site'],
  }
})
app.decorate('requirePermission', () => async () => {})
app.register(employeeRoutes)
afterAll(() => app.close())

beforeEach(() => {
  failRpc = false
  rpcCalls = []
  employee = {
    id: emp, company_id: company, warehouse_id: 'site', emp_code: 'E1', name: 'Fixture',
    monthly_salary: 26000, is_active: true, login_pin: 'old', emp_token_version: 3,
    archive_reason: null, archived_at: null,
  }
  vi.mocked(getDb).mockReturnValue({
    from,
    rpc: async (name: string, params: Row) => {
      rpcCalls.push({ name, params })
      if (failRpc) return { data: null, error: { message: 'forced revoke failure' } }
      const patch = params.p_patch as Row
      employee = {
        ...employee,
        ...patch,
        emp_token_version: params.p_revoke ? Number(employee.emp_token_version) + 1 : employee.emp_token_version,
      }
      return { data: employee, error: null }
    },
  } as unknown as ReturnType<typeof getDb>)
})

describe('atomic employee change and session revoke', () => {
  it('applies a PIN change and session bump in one RPC', async () => {
    const res = await app.inject({ method: 'PATCH', url: `/api/admin/employees/${emp}`, payload: { pin: '1234' } })
    expect(res.statusCode).toBe(200)
    expect(rpcCalls).toEqual([expect.objectContaining({
      name: 'apply_employee_change_and_revoke_v1',
      params: expect.objectContaining({ p_revoke: true }),
    })])
    expect(employee.emp_token_version).toBe(4)
  })

  it('does not report success when the atomic change fails', async () => {
    failRpc = true
    const before = { ...employee }
    const res = await app.inject({ method: 'POST', url: `/api/admin/employees/${emp}/archive`, payload: { reason: 'archived' } })
    expect(res.statusCode).toBe(400)
    expect(employee).toEqual(before)
  })

  it('restores through the same atomic RPC', async () => {
    employee.is_active = false
    employee.archive_reason = 'archived'
    const res = await app.inject({ method: 'POST', url: `/api/admin/employees/${emp}/restore` })
    expect(res.statusCode).toBe(200)
    expect(rpcCalls[0].name).toBe('apply_employee_change_and_revoke_v1')
    expect(employee.is_active).toBe(true)
    expect(employee.emp_token_version).toBe(4)
  })
})
