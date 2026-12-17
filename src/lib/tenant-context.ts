import type { FastifyReply, FastifyRequest } from 'fastify'
import { env } from '../config.js'
import { requireCompanyId, resolveCompanyId } from './company-scope.js'

/**
 * For tenant-owned resources:
 * - legacy (no companies table, TENANT_MODE off): proceed without company filter
 * - tenant mode / company memberships present: require companyId
 */
export async function getWriteCompanyId(
  req: FastifyRequest,
  reply: FastifyReply,
): Promise<{ ok: true; companyId: string | null; legacy: boolean } | { ok: false }> {
  if (env.TENANT_MODE || (req.admin?.company_ids?.length ?? 0) > 0) {
    const r = await requireCompanyId(req, reply)
    if (!r.ok) return { ok: false }
    if (r.legacy) return { ok: true, companyId: null, legacy: true }
    return { ok: true, companyId: r.companyId, legacy: false }
  }
  const r = await resolveCompanyId(req, reply)
  if (!r.ok) return { ok: false }
  return { ok: true, companyId: r.companyId, legacy: r.legacy }
}

export async function getReadCompanyFilter(
  req: FastifyRequest,
  reply: FastifyReply,
): Promise<{ ok: true; companyId: string | null; legacy: boolean } | { ok: false }> {
  const r = await resolveCompanyId(req, reply)
  if (!r.ok) return { ok: false }
  if (r.legacy) return { ok: true, companyId: null, legacy: true }
  if (env.TENANT_MODE && !r.companyId && !req.admin?.is_super_admin) {
    // Empty company → empty result set rather than global leak
    return { ok: true, companyId: '__none__', legacy: false }
  }
  return { ok: true, companyId: r.companyId, legacy: false }
}
