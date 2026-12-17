import { getDb } from '../db/supabase.js'

export class PlatformAuditError extends Error {
  code: 'AUDIT_TABLE_REQUIRED' | 'AUDIT_WRITE_FAILED'
  constructor(code: PlatformAuditError['code'], message: string) {
    super(message)
    this.code = code
  }
}

/** Persist platform action; fails closed for sensitive operations when audit cannot be recorded. */
export async function requirePlatformAudit(opts: {
  actorUserId: string
  action: string
  companyId?: string | null
  resourceType?: string
  resourceId?: string
  metadata?: Record<string, unknown>
}) {
  const db = getDb()
  const { error } = await db.from('audit_logs').insert({
    company_id: opts.companyId ?? null,
    actor_user_id: opts.actorUserId,
    action: opts.action,
    resource_type: opts.resourceType ?? null,
    resource_id: opts.resourceId ?? null,
    metadata: opts.metadata ?? {},
  })
  if (!error) return
  if (/relation .* does not exist/i.test(error.message)) {
    throw new PlatformAuditError(
      'AUDIT_TABLE_REQUIRED',
      'audit_logs table is required for this platform action (apply tenant migration on test/staging)',
    )
  }
  throw new PlatformAuditError('AUDIT_WRITE_FAILED', error.message)
}

/** Non-sensitive reads / logging attempts — never blocks. */
export async function tryPlatformAudit(opts: Parameters<typeof requirePlatformAudit>[0]) {
  try {
    await requirePlatformAudit(opts)
  } catch {
    /* optional */
  }
}