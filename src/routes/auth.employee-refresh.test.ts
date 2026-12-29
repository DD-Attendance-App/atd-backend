import Fastify from 'fastify'
import { describe, expect, it, vi } from 'vitest'
import { getDb } from '../db/supabase.js'
import { signEmpToken } from '../lib/emp-jwt.js'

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
vi.mock('../lib/admin-jwt.js', () => ({ verifyAdminToken: vi.fn() }))
vi.mock('../lib/bootstrap-profile.js', () => ({ ensureAdminUserProfile: vi.fn() }))

import { authRoutes } from './auth.js'

const app = Fastify()
app.register(authRoutes)

describe('POST /api/auth/employee/refresh', () => {
  it('issues a new token for an open employee session', async () => {
    const token = await signEmpToken({ emp_id: 'emp-1', emp_code: 'E1', ver: 1 })
    vi.mocked(getDb).mockReturnValue({
      from: () => ({
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({
              data: { id: 'emp-1', emp_code: 'E1', is_active: true, exit_date: null, last_working_day: null, emp_token_version: 1 },
              error: null,
            }),
          }),
        }),
      }),
    } as unknown as ReturnType<typeof getDb>)

    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/employee/refresh',
      headers: { authorization: `Bearer ${token}` },
    })
    expect(res.statusCode).toBe(200)
    expect(typeof res.json().token).toBe('string')
    expect(res.json().token.length).toBeGreaterThan(20)
  })

  it('rejects refresh after logout increments the session version', async () => {
    const token = await signEmpToken({ emp_id: 'emp-1', emp_code: 'E1', ver: 1 })
    vi.mocked(getDb).mockReturnValue({
      from: () => ({
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({
              data: { id: 'emp-1', emp_code: 'E1', is_active: true, exit_date: null, last_working_day: null, emp_token_version: 2 },
              error: null,
            }),
          }),
        }),
      }),
    } as unknown as ReturnType<typeof getDb>)

    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/employee/refresh',
      headers: { authorization: `Bearer ${token}` },
    })
    expect(res.statusCode).toBe(401)
  })

  it('revokes the current employee session on logout', async () => {
    const token = await signEmpToken({ emp_id: 'emp-1', emp_code: 'E1', ver: 1 })
    const bumps: string[] = []
    vi.mocked(getDb).mockReturnValue({
      from: () => ({
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({ data: { emp_token_version: 1 }, error: null }),
          }),
        }),
      }),
      rpc: async (name: string) => {
        bumps.push(name)
        return { data: 2, error: null }
      },
    } as unknown as ReturnType<typeof getDb>)

    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/employee/logout',
      headers: { authorization: `Bearer ${token}` },
    })
    expect(res.statusCode).toBe(200)
    expect(bumps).toEqual(['bump_employee_token_version_v1'])
  })

  it('rejects refresh after the employee portal is closed', async () => {
    const token = await signEmpToken({ emp_id: 'emp-1', emp_code: 'E1' })
    vi.mocked(getDb).mockReturnValue({
      from: () => ({
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({
              data: { id: 'emp-1', emp_code: 'E1', is_active: false, exit_date: '2020-01-01', last_working_day: '2020-01-01' },
              error: null,
            }),
          }),
        }),
      }),
    } as unknown as ReturnType<typeof getDb>)

    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/employee/refresh',
      headers: { authorization: `Bearer ${token}` },
    })
    expect(res.statusCode).toBe(401)
  })
})
