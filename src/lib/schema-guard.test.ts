import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'

vi.mock('../config.js', () => ({
  env: {
    TENANT_MODE: false,
    NODE_ENV: 'test',
  },
}))

vi.mock('../db/supabase.js', () => ({
  getDb: vi.fn(),
}))

import { env } from '../config.js'
import { getDb } from '../db/supabase.js'
import { checkTenantSchemaGuard } from './schema-guard.js'

describe('P1-C13 schema guard', () => {
  beforeEach(() => {
    vi.mocked(env).TENANT_MODE = false as never
    ;(env as { NODE_ENV: string }).NODE_ENV = 'test'
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('fails when TENANT_MODE=true and v7 missing', async () => {
    ;(env as { TENANT_MODE: boolean }).TENANT_MODE = true
    vi.mocked(getDb).mockReturnValue({
      from: () => ({
        select: () => Promise.resolve({ data: [], error: null }),
      }),
    } as never)

    const r = await checkTenantSchemaGuard()
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.reason).toMatch(/requires schema version v7/)
  })

  it('fails production when v7 present but TENANT_MODE false', async () => {
    ;(env as { TENANT_MODE: boolean }).TENANT_MODE = false
    ;(env as { NODE_ENV: string }).NODE_ENV = 'production'
    vi.mocked(getDb).mockReturnValue({
      from: () => ({
        select: () => Promise.resolve({ data: [{ version: 'v7' }], error: null }),
      }),
    } as never)

    const r = await checkTenantSchemaGuard()
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.reason).toMatch(/TENANT_MODE is not true/)
  })

  it('allows legacy P0 when schema table missing and TENANT_MODE false', async () => {
    ;(env as { TENANT_MODE: boolean }).TENANT_MODE = false
    ;(env as { NODE_ENV: string }).NODE_ENV = 'test'
    vi.mocked(getDb).mockReturnValue({
      from: () => ({
        select: () => Promise.resolve({
          data: null,
          error: { message: 'relation "atd_schema_version" does not exist' },
        }),
      }),
    } as never)

    const r = await checkTenantSchemaGuard()
    expect(r.ok).toBe(true)
  })
})
