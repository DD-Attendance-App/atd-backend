import type { FastifyRequest } from 'fastify'
import { getDb } from '../db/supabase.js'
import { redactAuditValues } from '../lib/audit-redact.js'

export function adminActor(req: FastifyRequest): { actorUserId: string | null; actorLabel: string | null } {
  return {
    actorUserId: req.admin?.id ?? null,
    actorLabel: req.admin?.email ?? req.admin?.display_name ?? null,
  }
}

export type AuditCategory =
  | 'attendance'
  | 'payroll'
  | 'salary_payment'
  | 'employee'
  | 'company_settings'
  | 'bulk_import'

export async function writeAuditLog(input: {
  companyId: string
  category: AuditCategory
  action: string
  entityType?: string
  entityId?: string
  actorUserId?: string | null
  actorLabel?: string | null
  oldValues?: Record<string, unknown> | null
  newValues?: Record<string, unknown> | null
  metadata?: Record<string, unknown>
}): Promise<void> {
  const db = getDb()
  const { error } = await db.from('tenant_audit_log').insert({
    company_id: input.companyId,
    category: input.category,
    action: input.action,
    entity_type: input.entityType ?? null,
    entity_id: input.entityId ?? null,
    actor_user_id: input.actorUserId ?? null,
    actor_label: input.actorLabel ?? null,
    old_values: redactAuditValues(input.oldValues ?? null),
    new_values: redactAuditValues(input.newValues ?? null),
    metadata: input.metadata ?? {},
  })
  if (error && !/does not exist|schema cache/i.test(error.message)) {
    throw new Error(error.message)
  }
}