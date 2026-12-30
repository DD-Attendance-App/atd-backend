import Fastify from 'fastify'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { getDb } from '../db/supabase.js'
import { advanceRoutes } from './advances.js'

vi.mock('../db/supabase.js', () => ({ getDb: vi.fn() }))
vi.mock('../services/payroll-guard.js', () => ({ loadPayrollMonthRow: vi.fn(async () => null) }))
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

let app: ReturnType<typeof Fastify>

beforeEach(async () => {
  vi.mocked(getDb).mockReturnValue({ from: vi.fn(), rpc: vi.fn() } as unknown as ReturnType<typeof getDb>)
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

describe('advance client compatibility', () => {
  it('returns CLIENT_UPDATE_REQUIRED when operation_key is omitted', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/admin/advances',
      payload: {
        employee_id: employee,
        amount: 100,
        deduct_month: 12,
        deduct_year: 2026,
      },
    })
    expect(res.statusCode).toBe(400)
    expect(getDb().rpc).not.toHaveBeenCalled()
    expect(getDb().from).not.toHaveBeenCalled()
    const body = res.json()
    expect(body.code).toBe('CLIENT_UPDATE_REQUIRED')
    expect(body.update?.android_min_version_name).toBe('2.1.0')
    expect(body.error).toMatch(/cannot record salary advances safely/i)
  })
})
