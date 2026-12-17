import { describe, expect, it, vi } from 'vitest'
import { PlatformAuditError, requirePlatformAudit } from './platform-audit.js'

vi.mock('../db/supabase.js', () => ({
  getDb: () => ({
    from: () => ({
      insert: async () => ({ error: { message: 'relation "audit_logs" does not exist' } }),
    }),
  }),
}))

describe('requirePlatformAudit', () => {
  it('fails closed when audit_logs table is missing', async () => {
    await expect(
      requirePlatformAudit({
        actorUserId: '00000000-0000-4000-8000-000000000001',
        action: 'company.status.suspended',
      }),
    ).rejects.toBeInstanceOf(PlatformAuditError)
  })
})