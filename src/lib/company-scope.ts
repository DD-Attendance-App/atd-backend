import type { FastifyReply, FastifyRequest } from 'fastify'
import { env } from '../config.js'
import { getDb } from '../db/supabase.js'
import { interpretCompanyTableError, resolveRequestedCompanyId } from './tenant-auth.js'

export type CompanyResolveOk = {
  ok: true
  companyId: string | null
  companyIds: string[]
  legacy: boolean
  companyRole: string | null
}

/**
 * Resolve active company for an admin request.
 * - TENANT_MODE=false + missing companies table → legacy (warehouse-only P0).
 * - TENANT_MODE=true → fail closed on missing tables, DB errors, invalid membership.
 * - X-Company-Id never trusted without membership (platform admin may select any id).
 */
export async function resolveCompanyId(
  req: FastifyRequest,
  reply: FastifyReply,
): Promise<CompanyResolveOk | { ok: false }> {
  const admin = req.admin
  if (!admin) {
    reply.code(401).send({ error: 'Unauthorized' })
    return { ok: false }
  }

  const headerRaw = req.headers['x-company-id']
  const requested = typeof headerRaw === 'string' ? headerRaw.trim() : ''
  const isPlatform = Boolean(admin.is_super_admin)

  const db = getDb()
  const { data: memberships, error } = await db
    .from('company_members')
    .select('company_id, role, is_active')
    .eq('user_id', admin.id)
    .eq('is_active', true)

  if (error) {
    const mode = interpretCompanyTableError(error.message, env.TENANT_MODE)
    if (mode === 'legacy') {
      return { ok: true, companyId: null, companyIds: [], legacy: true, companyRole: null }
    }
    reply.code(503).send({
      error: 'Tenant tables unavailable. Enable migration or set TENANT_MODE=false only for legacy P0.',
      code: 'TENANT_UNAVAILABLE',
    })
    return { ok: false }
  }

  const rows = (memberships ?? []).filter(m => m.is_active !== false)
  let companyIds = rows.map(r => r.company_id as string)
  const roleByCompany = new Map(rows.map(r => [r.company_id as string, r.role as string]))

  // P1-C13: deny suspended companies (and drop them from active membership set)
  if (companyIds.length > 0) {
    const { data: cos, error: cosErr } = await db
      .from('companies')
      .select('id, status')
      .in('id', companyIds)
    if (cosErr) {
      const mode = interpretCompanyTableError(cosErr.message, env.TENANT_MODE)
      if (mode === 'legacy') {
        return { ok: true, companyId: null, companyIds: [], legacy: true, companyRole: null }
      }
      reply.code(503).send({ error: 'Company status lookup failed', code: 'TENANT_UNAVAILABLE' })
      return { ok: false }
    }
    const active = new Set(
      (cos ?? [])
        .filter(c => c.status === 'active' || c.status === 'trial')
        .map(c => c.id as string),
    )
    companyIds = companyIds.filter(id => active.has(id))
  }

  const resolved = resolveRequestedCompanyId(requested || undefined, companyIds, isPlatform)
  if (!resolved.ok) {
    reply.code(403).send({ error: resolved.reason })
    return { ok: false }
  }

  if (resolved.companyId) {
    const { data: co } = await db
      .from('companies')
      .select('id, status')
      .eq('id', resolved.companyId)
      .maybeSingle()
    if (!co) {
      reply.code(403).send({ error: 'Forbidden — company selection is invalid or stale' })
      return { ok: false }
    }
    if (co.status === 'suspended') {
      reply.code(403).send({ error: 'Company suspended', code: 'COMPANY_SUSPENDED' })
      return { ok: false }
    }
    if (co.status !== 'active' && co.status !== 'trial') {
      reply.code(403).send({ error: 'Company is not active' })
      return { ok: false }
    }
  }

  if (env.TENANT_MODE && !isPlatform && !resolved.companyId) {
    return {
      ok: true,
      companyId: null,
      companyIds,
      legacy: false,
      companyRole: null,
    }
  }

  const companyRole = resolved.companyId
    ? (roleByCompany.get(resolved.companyId) ?? null)
    : null

  return {
    ok: true,
    companyId: resolved.companyId,
    companyIds,
    legacy: false,
    companyRole,
  }
}

export async function requireCompanyId(
  req: FastifyRequest,
  reply: FastifyReply,
): Promise<{ ok: true; companyId: string; legacy: boolean } | { ok: false }> {
  const resolved = await resolveCompanyId(req, reply)
  if (!resolved.ok) return { ok: false }

  if (resolved.legacy) {
    if (env.TENANT_MODE) {
      reply.code(503).send({ error: 'TENANT_MODE requires migrated company tables' })
      return { ok: false }
    }
    return { ok: true, companyId: '', legacy: true }
  }

  if (!resolved.companyId) {
    reply.code(403).send({
      error: 'No company context. Complete onboarding or send X-Company-Id for a company you belong to.',
      code: 'COMPANY_REQUIRED',
    })
    return { ok: false }
  }

  return { ok: true, companyId: resolved.companyId, legacy: false }
}

export async function assertCompanyAccess(
  req: FastifyRequest,
  reply: FastifyReply,
  companyId: string | null | undefined,
): Promise<boolean> {
  if (!companyId) {
    reply.code(400).send({ error: 'company_id required' })
    return false
  }

  if (req.admin!.is_super_admin) {
    const db = getDb()
    const { data: co } = await db.from('companies').select('status').eq('id', companyId).maybeSingle()
    if (co?.status === 'suspended') {
      reply.code(403).send({ error: 'Company suspended', code: 'COMPANY_SUSPENDED' })
      return false
    }
    return true
  }

  const db = getDb()
  const { data, error } = await db
    .from('company_members')
    .select('company_id, companies!inner(status)')
    .eq('user_id', req.admin!.id)
    .eq('company_id', companyId)
    .eq('is_active', true)
    .maybeSingle()

  if (error) {
    const mode = interpretCompanyTableError(error.message, env.TENANT_MODE)
    if (mode === 'legacy') {
      if (env.TENANT_MODE) {
        reply.code(503).send({ error: 'Tenant tables unavailable' })
        return false
      }
      return true
    }
    reply.code(500).send({ error: error.message })
    return false
  }

  if (!data) {
    reply.code(403).send({ error: 'Forbidden — company access denied' })
    return false
  }
  const co = data.companies as { status?: string } | { status?: string }[] | null
  const status = Array.isArray(co) ? co[0]?.status : co?.status
  if (status === 'suspended') {
    reply.code(403).send({ error: 'Company suspended', code: 'COMPANY_SUSPENDED' })
    return false
  }
  return true
}

/** Filter a query builder by company_id when not legacy. */
export function applyCompanyFilter<T extends { eq: (col: string, val: string) => T }>(
  query: T,
  companyId: string | null,
  legacy: boolean,
): T {
  if (legacy || !companyId) return query
  return query.eq('company_id', companyId)
}
