import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import { env } from '../config.js'
import { getDb } from '../db/supabase.js'
import { PlatformAuditError, requirePlatformAudit } from '../lib/platform-audit.js'
import { registrationAllowed } from '../lib/registration.js'

function auditFailureReply(reply: { code: (n: number) => { send: (b: unknown) => unknown } }, err: unknown) {
  if (err instanceof PlatformAuditError) {
    const status = err.code === 'AUDIT_TABLE_REQUIRED' ? 503 : 500
    return reply.code(status).send({ error: err.message, code: err.code })
  }
  return reply.code(500).send({ error: err instanceof Error ? err.message : 'Audit failed' })
}

function denyUnlessPlatform(
  req: { admin?: { is_super_admin?: boolean; aal?: string | null; id?: string } },
  reply: { code: (n: number) => { send: (b: unknown) => unknown } },
) {
  if (!req.admin?.is_super_admin) {
    reply.code(403).send({ error: 'Platform access required' })
    return false
  }
  if (env.PLATFORM_MFA_REQUIRED && req.admin.aal !== 'aal2') {
    reply.code(403).send({
      error: 'Platform Super Admin requires a verified authenticator challenge.',
      code: 'MFA_REQUIRED',
    })
    return false
  }
  return true
}

export const platformRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('preHandler', app.authenticateAdmin)

  app.get('/api/platform/overview', async (req, reply) => {
    if (!denyUnlessPlatform(req, reply)) return
    const db = getDb()
    const warnings: string[] = []
    let companies = 0
    let users = 0
    let employees = 0
    let activeCompanies = 0
    let suspendedCompanies = 0

    const c = await db.from('companies').select('*', { count: 'exact', head: true })
    if (c.error) {
      if (!/relation .* does not exist/i.test(c.error.message)) {
        return reply.code(500).send({ error: c.error.message })
      }
      warnings.push('Tenant schema not migrated (companies table missing)')
    } else {
      companies = c.count ?? 0
      const { data: byStatus } = await db.from('companies').select('status')
      for (const row of byStatus ?? []) {
        if (row.status === 'suspended') suspendedCompanies++
        else if (row.status === 'active' || row.status === 'trial') activeCompanies++
      }
    }

    const u = await db.from('user_profiles').select('*', { count: 'exact', head: true })
    users = u.count ?? 0
    const e = await db.from('employees').select('*', { count: 'exact', head: true })
    employees = e.count ?? 0

    return { companies, users, employees, activeCompanies, suspendedCompanies, warnings }
  })

  app.get('/api/platform/companies', async (req, reply) => {
    if (!denyUnlessPlatform(req, reply)) return
    const q = req.query as { offset?: string; limit?: string; search?: string }
    const offset = Math.max(0, Number(q.offset) || 0)
    const limit = Math.min(100, Math.max(10, Number(q.limit) || 25))
    const db = getDb()
  let builder = db
      .from('companies')
      .select('id, name, slug, status, plan_code, owner_user_id, created_at, updated_at', { count: 'exact' })
      .order('created_at', { ascending: false })
      .range(offset, offset + limit - 1)
    if (q.search?.trim()) {
      builder = builder.ilike('name', `%${q.search.trim()}%`)
    }
    const { data, error, count } = await builder
    if (error) {
      if (/relation .* does not exist/i.test(error.message)) {
        return { companies: [], setupRequired: true }
      }
      return reply.code(500).send({ error: error.message })
    }
    return { companies: data ?? [], total: count ?? 0, offset, limit }
  })

  app.patch('/api/platform/companies/:id', async (req, reply) => {
    if (!denyUnlessPlatform(req, reply)) return
    const { id } = req.params as { id: string }
    const parsed = z.object({
      status: z.enum(['active', 'suspended', 'trial']).optional(),
      name: z.string().min(1).max(120).optional(),
    }).safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: 'Check the submitted values.' })

    const db = getDb()
    const { data: before } = await db
      .from('companies')
      .select('id, name, slug, status, plan_code, updated_at')
      .eq('id', id)
      .maybeSingle()
    if (!before) return reply.code(404).send({ error: 'Not found' })

    const { data, error } = await db
      .from('companies')
      .update(parsed.data)
      .eq('id', id)
      .select('id, name, slug, status, plan_code, updated_at')
      .maybeSingle()
    if (error) return reply.code(500).send({ error: error.message })
    if (!data) return reply.code(404).send({ error: 'Not found' })

    try {
      await requirePlatformAudit({
        actorUserId: req.admin!.id,
        companyId: id,
        action: parsed.data.status ? `company.status.${parsed.data.status}` : 'company.update',
        resourceType: 'company',
        resourceId: id,
        metadata: { before, patch: parsed.data },
      })
    } catch (auditErr) {
      const { error: rollbackErr } = await db.from('companies').update({
        name: before.name,
        status: before.status,
        plan_code: before.plan_code,
      }).eq('id', id)
      if (rollbackErr) {
        return reply.code(500).send({
          error: 'Audit failed and automatic rollback failed — verify company state manually',
          code: 'AUDIT_ROLLBACK_FAILED',
          rollback: rollbackErr.message,
        })
      }
      return auditFailureReply(reply, auditErr)
    }

    return { company: data }
  })

  app.get('/api/platform/users', async (req, reply) => {
    if (!denyUnlessPlatform(req, reply)) return
    const q = req.query as { q?: string; offset?: string; limit?: string }
    const offset = Math.max(0, Number(q.offset) || 0)
    const limit = Math.min(100, Math.max(10, Number(q.limit) || 25))
    const db = getDb()
    let query = db
      .from('user_profiles')
      .select('id, email, display_name, role, is_active, is_super_admin, created_at', { count: 'exact' })
      .order('created_at', { ascending: false })
      .range(offset, offset + limit - 1)
    if (q.q?.trim()) {
      query = query.or(`email.ilike.%${q.q.trim()}%,display_name.ilike.%${q.q.trim()}%`)
    }
    const { data, error, count } = await query
    if (error) return reply.code(500).send({ error: error.message })
    return { users: data ?? [], total: count ?? 0, offset, limit }
  })

  app.post('/api/platform/users', async (req, reply) => {
    if (!denyUnlessPlatform(req, reply)) return
    const parsed = z.object({
      email: z.string().email(),
      display_name: z.string().min(1).max(120).optional(),
      role: z.enum(['admin', 'manager', 'viewer']).default('admin'),
    }).safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: 'Check the submitted values.' })

    const email = parsed.data.email.trim().toLowerCase()
    const db = getDb()
    const { data: invite, error: inviteErr } = await db.auth.admin.inviteUserByEmail(email, {
      data: { display_name: parsed.data.display_name ?? '' },
    })
    if (inviteErr) {
      if (/already been registered|already exists/i.test(inviteErr.message)) {
        return reply.code(409).send({ error: 'User already exists — find them in the list and adjust role or status.' })
      }
      return reply.code(500).send({ error: inviteErr.message })
    }
    const userId = invite.user?.id
    if (!userId) return reply.code(500).send({ error: 'Invite succeeded but user id missing' })

    const { error: profileErr } = await db.from('user_profiles').upsert({
      id: userId,
      email,
      display_name: parsed.data.display_name ?? null,
      role: parsed.data.role,
      is_active: true,
      is_super_admin: false,
    }, { onConflict: 'id' })
    if (profileErr) return reply.code(500).send({ error: profileErr.message })

    try {
      await requirePlatformAudit({
        actorUserId: req.admin!.id,
        action: 'user.invite',
        resourceType: 'user_profile',
        resourceId: userId,
        metadata: { email, role: parsed.data.role },
      })
    } catch (auditErr) {
      return auditFailureReply(reply, auditErr)
    }

    return reply.code(201).send({
      user: {
        id: userId,
        email,
        display_name: parsed.data.display_name ?? null,
        role: parsed.data.role,
        is_active: true,
        is_super_admin: false,
      },
      note: registrationAllowed()
        ? 'User received an invite email (requires SMTP in Supabase).'
        : 'User invited; public self-registration remains off.',
    })
  })

  app.patch('/api/platform/users/:id', async (req, reply) => {
    if (!denyUnlessPlatform(req, reply)) return
    const { id } = req.params as { id: string }
    const parsed = z.object({
      is_active: z.boolean().optional(),
      role: z.enum(['admin', 'manager', 'viewer']).optional(),
    }).safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: 'Check the submitted values.' })

    const { data: target } = await getDb()
      .from('user_profiles')
      .select('id, is_super_admin, role')
      .eq('id', id)
      .maybeSingle()
    if (!target) return reply.code(404).send({ error: 'Not found' })
    if (target.is_super_admin || target.role === 'super_admin') {
      return reply.code(403).send({ error: 'Cannot modify platform administrator via this API' })
    }

    const patch: Record<string, unknown> = {}
    if (parsed.data.is_active !== undefined) patch.is_active = parsed.data.is_active
    if (parsed.data.role) patch.role = parsed.data.role

    const db = getDb()
    const { data: beforeUser } = await db
      .from('user_profiles')
      .select('id, email, display_name, role, is_active')
      .eq('id', id)
      .maybeSingle()

    const { data, error } = await db
      .from('user_profiles')
      .update(patch)
      .eq('id', id)
      .select('id, email, display_name, role, is_active, is_super_admin, created_at')
      .maybeSingle()
    if (error) return reply.code(500).send({ error: error.message })

    try {
      await requirePlatformAudit({
        actorUserId: req.admin!.id,
        action: 'user.update',
        resourceType: 'user_profile',
        resourceId: id,
        metadata: { before: beforeUser, patch },
      })
    } catch (auditErr) {
      if (beforeUser) {
        const { error: rollbackErr } = await db.from('user_profiles').update({
          is_active: beforeUser.is_active,
          role: beforeUser.role,
        }).eq('id', id)
        if (rollbackErr) {
          return reply.code(500).send({
            error: 'Audit failed and automatic rollback failed — verify user state manually',
            code: 'AUDIT_ROLLBACK_FAILED',
            rollback: rollbackErr.message,
          })
        }
      }
      return auditFailureReply(reply, auditErr)
    }

    return { user: data }
  })

  app.get('/api/platform/plans', async (req, reply) => {
    if (!denyUnlessPlatform(req, reply)) return
    const { data, error } = await getDb()
      .from('plans')
      .select('*')
      .order('code')
    if (error) {
      if (/relation .* does not exist/i.test(error.message)) {
        return {
          plans: [
            { code: 'free', name: 'Free (provisional)', limits_enforced: false, provisional: true },
            { code: 'paid', name: 'Paid (provisional)', limits_enforced: false, provisional: true },
          ],
          setupRequired: true,
        }
      }
      return reply.code(500).send({ error: error.message })
    }
    return { plans: data ?? [] }
  })

  app.patch('/api/platform/companies/:id/entitlements', async (req, reply) => {
    if (!denyUnlessPlatform(req, reply)) return
    const { id } = req.params as { id: string }
    const parsed = z.object({
      plan_code: z.string().min(1).optional(),
      limits_enforced: z.boolean().optional(),
    }).safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: 'Check the submitted values.' })

    const db = getDb()
    const { data: beforeEnt } = await db
      .from('company_entitlements')
      .select('*')
      .eq('company_id', id)
      .maybeSingle()

    const row: Record<string, unknown> = { company_id: id, updated_at: new Date().toISOString() }
    if (parsed.data.plan_code) row.plan_code = parsed.data.plan_code
    if (parsed.data.limits_enforced !== undefined) row.limits_enforced = parsed.data.limits_enforced

    const { data, error } = await db
      .from('company_entitlements')
      .upsert(row, { onConflict: 'company_id' })
      .select('*')
      .maybeSingle()
    if (error) {
      if (/relation .* does not exist/i.test(error.message)) {
        return reply.code(400).send({ error: 'Entitlements table missing — run tenant migration on test project' })
      }
      return reply.code(500).send({ error: error.message })
    }

    try {
      await requirePlatformAudit({
        actorUserId: req.admin!.id,
        companyId: id,
        action: 'company.entitlements.update',
        resourceType: 'company_entitlements',
        resourceId: id,
        metadata: { before: beforeEnt, patch: parsed.data },
      })
    } catch (auditErr) {
      if (beforeEnt) {
        await db.from('company_entitlements').upsert(beforeEnt, { onConflict: 'company_id' })
      } else {
        await db.from('company_entitlements').delete().eq('company_id', id)
      }
      return auditFailureReply(reply, auditErr)
    }

    return { entitlements: data }
  })

  app.get('/api/platform/audit-logs', async (req, reply) => {
    if (!denyUnlessPlatform(req, reply)) return
    const q = req.query as { company_id?: string; limit?: string }
    const limit = Math.min(100, Math.max(10, Number(q.limit) || 50))
    let query = getDb()
      .from('audit_logs')
      .select('id, company_id, actor_user_id, action, resource_type, resource_id, metadata, created_at')
      .order('created_at', { ascending: false })
      .limit(limit)
    if (q.company_id) query = query.eq('company_id', q.company_id)
    const { data, error } = await query
    if (error) {
      if (/relation .* does not exist/i.test(error.message)) {
        return { logs: [], setupRequired: true }
      }
      return reply.code(500).send({ error: error.message })
    }
    return { logs: data ?? [] }
  })

  app.get('/api/platform/mfa/status', async (req, reply) => {
    if (!req.admin?.is_super_admin) return reply.code(403).send({ error: 'Platform access required' })
    return {
      required: env.PLATFORM_MFA_REQUIRED,
      aal: req.admin.aal ?? 'aal1',
      verified: req.admin.aal === 'aal2',
    }
  })

  app.post('/api/platform/mfa/events', async (req, reply) => {
    if (!req.admin?.is_super_admin) return reply.code(403).send({ error: 'Platform access required' })
    const parsed = z.object({
      action: z.enum(['enroll_started', 'enroll_verified', 'challenge_verified', 'factor_replaced']),
      factor_id: z.string().max(80).optional(),
    }).safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: 'Check the MFA event.' })
    const { error } = await getDb().from('platform_mfa_events').insert({
      user_id: req.admin.id,
      action: parsed.data.action,
      factor_id: parsed.data.factor_id ?? null,
      aal: req.admin.aal ?? null,
    })
    if (error && !/does not exist|schema cache/i.test(error.message)) {
      return reply.code(503).send({ error: 'Could not record the MFA event.' })
    }
    return { ok: true }
  })

  app.get('/api/platform/permissions', async (req, reply) => {
    if (!denyUnlessPlatform(req, reply)) return
    return {
      matrix: [
        { capability: 'Platform console', roles: ['platform_super_admin'] },
        { capability: 'Suspend companies', roles: ['platform_super_admin'] },
        { capability: 'Company settings', roles: ['owner', 'admin'] },
        { capability: 'Employees / attendance', roles: ['owner', 'admin', 'hr_manager', 'manager'] },
        { capability: 'Reports export', roles: ['owner', 'admin', 'hr_manager', 'manager', 'viewer'] },
      ],
      note: 'Enforced in API via permissionsFor(); company roles via company_members when TENANT_MODE.',
    }
  })
}