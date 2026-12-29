import Fastify from 'fastify'
import { afterAll, describe, expect, it, vi } from 'vitest'

vi.mock('../config.js', () => ({ env: { PLATFORM_MFA_REQUIRED: true } }))
vi.mock('../db/supabase.js', () => ({ getDb: vi.fn(() => ({ from: () => ({ insert: async () => ({ error: null }) }) })) }))
vi.mock('../lib/platform-audit.js', () => ({
  PlatformAuditError: class extends Error {},
  requirePlatformAudit: vi.fn(),
}))
vi.mock('../lib/registration.js', () => ({ registrationAllowed: () => false }))

import { platformRoutes } from './platform.js'

const app = Fastify()
app.decorate('authenticateAdmin', async (req) => {
  req.admin = {
    id: 'plat',
    role: 'super_admin',
    is_super_admin: true,
    permissions: [],
    warehouse_ids: [],
    company_ids: [],
    company_id: null,
    company_role: null,
    aal: (req.headers['x-test-aal'] as string | undefined) ?? 'aal1',
  }
})
await app.register(platformRoutes)
afterAll(() => app.close())

describe('platform MFA enforcement', () => {
  it('denies privileged platform APIs at AAL1', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/platform/overview' })
    expect(res.statusCode).toBe(403)
    expect(res.json().code).toBe('MFA_REQUIRED')
  })

  it('allows MFA status at AAL1 so enrollment can start', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/platform/mfa/status' })
    expect(res.statusCode).toBe(200)
    expect(res.json().required).toBe(true)
    expect(res.json().verified).toBe(false)
  })

  it('allows privileged platform APIs at AAL2', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/platform/permissions',
      headers: { 'x-test-aal': 'aal2' },
    })
    expect(res.statusCode).toBe(200)
  })
})
