import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockFrom = vi.fn()
const mockGuard = vi.fn()

vi.mock('../db/supabase.js', () => ({
  getDb: () => ({
    from: mockFrom,
  }),
}))

vi.mock('./schema-guard.js', () => ({
  checkTenantSchemaGuard: (...args: unknown[]) => mockGuard(...args),
}))

vi.mock('../config.js', () => ({
  env: {
    NODE_ENV: 'production',
    SUPABASE_URL: 'https://example.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'service-key',
    TENANT_MODE: true,
    DEPLOY_REVISION: 'abc123def456',
  },
}))

const V25 = 'v25-expense-operation-idempotency'
const V26 = 'v26-advance-operation-idempotency'

describe('collectReadiness', () => {
  beforeEach(() => {
    mockFrom.mockReset()
    mockGuard.mockReset()
    mockFrom.mockReturnValue({
      select: () => ({
        limit: () => Promise.resolve({ error: null }),
      }),
    })
    mockGuard.mockResolvedValue({ ok: true, versions: ['v7', V25, V26] })
  })

  it('passes when db, schema, v25/v26 and revision match', async () => {
    const { collectReadiness } = await import('./readiness.js')
    const report = await collectReadiness('abc123def456')
    expect(report.ok).toBe(true)
    expect(report.schema.capabilities?.v25_expense_idempotency).toBe(true)
    expect(report.schema.capabilities?.v26_advance_idempotency).toBe(true)
  })

  it('fails when revision does not match', async () => {
    const { collectReadiness } = await import('./readiness.js')
    const report = await collectReadiness('deadbeef')
    expect(report.ok).toBe(false)
    expect(report.revision_ok).toBe(false)
  })

  it('fails when v26 capability is missing in production', async () => {
    mockGuard.mockResolvedValue({ ok: true, versions: ['v7', V25] })
    const { collectReadiness } = await import('./readiness.js')
    const report = await collectReadiness('abc123def456')
    expect(report.ok).toBe(false)
    expect(report.schema.ok).toBe(false)
    expect(report.schema.capabilities?.v26_advance_idempotency).toBe(false)
  })
})