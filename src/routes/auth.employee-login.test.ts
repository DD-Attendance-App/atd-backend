import Fastify from 'fastify'
import { describe, expect, it, vi } from 'vitest'
import { getDb } from '../db/supabase.js'

vi.mock('../db/supabase.js', () => ({ getDb: vi.fn() }))
vi.mock('../config.js', () => ({
  env: {
    TENANT_MODE: true,
    BLOCK_SIGNUP_UI: false,
    PUBLIC_REGISTRATION: false,
    DEV_REGISTRATION: false,
    AUTH_PHONE_ENABLED: false,
    EMP_JWT_SECRET: 'test-secret-16chars',
    EMP_JWT_TTL_HOURS: 12,
  },
  registrationAllowed: () => false,
}))
vi.mock('../lib/emp-jwt.js', () => ({ signEmpToken: vi.fn(async () => 'tok'), verifyEmpToken: vi.fn() }))
vi.mock('../lib/pin.js', () => ({
  verifyPin: vi.fn(async () => true),
  isPinHashed: () => true,
  isValidPinFormat: () => true,
  hashPin: vi.fn(),
  normalizePinInput: (pin: unknown) => String(pin ?? '').replace(/\D/g, '').slice(0, 6),
}))
vi.mock('../lib/admin-jwt.js', () => ({ verifyAdminToken: vi.fn() }))
vi.mock('../lib/bootstrap-profile.js', () => ({ ensureAdminUserProfile: vi.fn() }))

import { authRoutes } from './auth.js'

const app = Fastify()
app.register(authRoutes)

describe('POST /api/auth/employee/login', () => {
  it('returns 409 when duplicate emp_code spans companies without company_id', async () => {
    vi.mocked(getDb).mockReturnValue({
      from: () => ({
        select: () => ({
          eq: async () => ({
            data: [
              { id: '1', emp_code: 'E1', login_pin: 'x', is_active: true, company_id: 'a', name: 'A' },
              { id: '2', emp_code: 'E1', login_pin: 'x', is_active: true, company_id: 'b', name: 'B' },
            ],
            error: null,
          }),
        }),
      }),
      auth: { resetPasswordForEmail: vi.fn() },
    } as unknown as ReturnType<typeof getDb>)

    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/employee/login',
      payload: { emp_code: 'E1', pin: 1234 },
    })
    expect(res.statusCode).toBe(409)
  })

  it('succeeds when company_id disambiguates duplicate emp_code', async () => {
    vi.mocked(getDb).mockReturnValue({
      from: () => ({
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({ data: { emp_token_version: 1 }, error: null }),
            then: (resolve: (value: unknown) => void) => resolve({
              data: [
                { id: '1', emp_code: 'E1', login_pin: '$2a$hash', is_active: true, company_id: 'a0000000-0000-4000-8000-000000000001', name: 'A', monthly_salary: 0, per_day_rate: 0, warehouse_id: null, warehouses: null },
                { id: '2', emp_code: 'E1', login_pin: '$2a$hash', is_active: true, company_id: 'b0000000-0000-4000-8000-000000000002', name: 'B', monthly_salary: 0, per_day_rate: 0, warehouse_id: null, warehouses: null },
              ],
              error: null,
            }),
          }),
        }),
        update: () => ({ eq: async () => ({ error: null }) }),
      }),
      auth: { resetPasswordForEmail: vi.fn() },
    } as unknown as ReturnType<typeof getDb>)

    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/employee/login',
      payload: { emp_code: 'E1', pin: '1234', company_id: 'b0000000-0000-4000-8000-000000000002' },
    })
    expect(res.statusCode).toBe(200)
    expect(res.json().employee.id).toBe('2')
    expect(res.json().employee.company_id).toBe('b0000000-0000-4000-8000-000000000002')
  })
})