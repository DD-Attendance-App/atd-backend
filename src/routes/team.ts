import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import { env } from '../config.js'
import { getDb } from '../db/supabase.js'
import { mapProfileRoleToCompany } from '../lib/company-roles.js'
import {
  canAssignRole,
  userIdsSharingCompanies,
  userIdsSharingWarehouses,
} from '../lib/tenant-auth.js'
import { assertWarehouseAccess, canAccessAllWarehouses } from '../lib/warehouse-scope.js'

function isMissingRelation(message: string) {
  return /relation .* does not exist|Could not find the table|column .* does not exist/i.test(message)
}

const COMPANY_ROLES = ['admin', 'manager', 'viewer'] as const

type DbClient = ReturnType<typeof getDb>

/** Map API profile role → company_members.role (never escalate to company owner). */
function companyMemberRoleFromProfile(profileRole: string): string {
  const mapped = mapProfileRoleToCompany(profileRole, false)
  return mapped === 'owner' ? 'admin' : mapped
}

async function cleanupCreatedUser(db: DbClient, userId: string) {
  try {
    await db.from('warehouse_members').delete().eq('user_id', userId)
    await db.from('company_members').delete().eq('user_id', userId)
    await db.from('user_profiles').delete().eq('id', userId)
    await db.auth.admin.deleteUser(userId)
  } catch {
    /* best-effort rollback after partial create */
  }
}

/**
 * P1-C07: warehouse_members require an active company_members row for the warehouse company.
 * Create membership for new users only. Never reactivate a suspended member.
 */
async function ensureActiveCompanyMembership(
  db: DbClient,
  opts: { userId: string; companyId: string; role: string; createOnly?: boolean },
): Promise<{ ok: true } | { ok: false; error: string; status?: number }> {
  const role = companyMemberRoleFromProfile(opts.role)
  const existing = await db.from('company_members')
    .select('user_id, role, is_active')
    .eq('user_id', opts.userId)
    .eq('company_id', opts.companyId)
    .maybeSingle()
  if (existing.error && !isMissingRelation(existing.error.message)) {
    return { ok: false, error: existing.error.message }
  }
  if (existing.data) {
    if (existing.data.is_active === false) {
      return {
        ok: false,
        status: 409,
        error: 'This member is suspended in the selected company. Reactivate them before changing access.',
      }
    }
    if (opts.createOnly) return { ok: true }
    const { error } = await db.from('company_members')
      .update({ role })
      .eq('user_id', opts.userId)
      .eq('company_id', opts.companyId)
      .eq('is_active', true)
    if (error) return { ok: false, error: error.message }
    return { ok: true }
  }

  const { error } = await db.from('company_members').insert({
    company_id: opts.companyId,
    user_id: opts.userId,
    role,
    is_active: true,
  })

  if (error) {
    if (isMissingRelation(error.message)) {
      return {
        ok: false,
        error: 'company_members missing. Run tenant foundation migrations in Supabase.',
      }
    }
    return { ok: false, error: error.message }
  }
  return { ok: true }
}

async function requireActiveCompanyMember(
  db: DbClient,
  userId: string,
  companyId: string,
): Promise<{ ok: true; role: string } | { ok: false; status: number; error: string }> {
  const { data, error } = await db.from('company_members')
    .select('user_id, role, is_active')
    .eq('user_id', userId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (error) return { ok: false, status: 503, error: 'Could not verify company membership.' }
  if (!data) return { ok: false, status: 403, error: 'User is not a member of this company' }
  if (data.is_active === false) {
    return { ok: false, status: 409, error: 'This member is suspended in the selected company.' }
  }
  return { ok: true, role: String(data.role ?? '') }
}

async function resolveWarehouseCompanyId(
  db: DbClient,
  warehouseId: string,
): Promise<{ companyId: string | null; error?: string }> {
  const { data, error } = await db
    .from('warehouses')
    .select('id, company_id')
    .eq('id', warehouseId)
    .maybeSingle()
  if (error) {
    if (/column .*company_id/i.test(error.message)) {
      return { companyId: null }
    }
    return { companyId: null, error: error.message }
  }
  if (!data) return { companyId: null, error: 'Warehouse not found' }
  return { companyId: (data.company_id as string | null) ?? null }
}

export const teamRoutes: FastifyPluginAsync = async (app) => {
  app.get('/api/admin/team', {
    preHandler: [app.authenticateAdmin, app.requirePermission('users:manage')],
  }, async (req, reply) => {
    const admin = req.admin!
    const db = getDb()

    const { data: memberships, error: memErr } = await db
      .from('warehouse_members')
      .select('user_id, warehouse_id, role, warehouses(id, name, code)')

    if (memErr && isMissingRelation(memErr.message)) {
      return {
        members: [],
        setupRequired: true,
        message: memErr.message,
      }
    }
    if (memErr) return reply.code(500).send({ error: memErr.message })

    const allMemberships = memberships ?? []

    // Prefer company membership (Phase 1); fall back to warehouse share (P0) only if no company_ids
    let allowedUserIds: Set<string>
    const useCompany = admin.company_ids.length > 0 || env.TENANT_MODE

    if (useCompany) {
      const { data: cMem, error: cErr } = await db
        .from('company_members')
        .select('user_id, company_id, role, is_active')
      if (cErr) {
        if (env.TENANT_MODE || !isMissingRelation(cErr.message)) {
          return reply.code(env.TENANT_MODE ? 503 : 500).send({ error: cErr.message })
        }
        allowedUserIds = userIdsSharingWarehouses(
          admin.id,
          admin.warehouse_ids,
          allMemberships.map(m => ({ user_id: m.user_id as string, warehouse_id: m.warehouse_id as string })),
          canAccessAllWarehouses(admin),
        )
      } else {
        allowedUserIds = userIdsSharingCompanies(
          admin.id,
          admin.company_ids,
          (cMem ?? []) as { user_id: string; company_id: string; role: string; is_active?: boolean }[],
          canAccessAllWarehouses(admin),
        )
        // Optionally narrow to active company header
        if (admin.company_id && !canAccessAllWarehouses(admin)) {
          const inCompany = new Set(
            (cMem ?? [])
              .filter(m => m.company_id === admin.company_id && m.is_active !== false)
              .map(m => m.user_id as string),
          )
          inCompany.add(admin.id)
          allowedUserIds = new Set([...allowedUserIds].filter(id => inCompany.has(id)))
        }
      }
    } else {
      allowedUserIds = userIdsSharingWarehouses(
        admin.id,
        admin.warehouse_ids,
        allMemberships.map(m => ({ user_id: m.user_id as string, warehouse_id: m.warehouse_id as string })),
        canAccessAllWarehouses(admin),
      )
    }

    if (allowedUserIds.size === 0) {
      return { members: [], setupRequired: false }
    }

    let profiles: Array<Record<string, unknown>> | null = null
    let profileError: { message: string } | null = null

    {
      const res = await db
        .from('user_profiles')
        .select('id, role, display_name, email, is_super_admin, is_active')
        .in('id', [...allowedUserIds])
        .neq('role', 'employee')
        .order('role')
      if (res.error && isMissingRelation(res.error.message)) {
        const fallback = await db
          .from('user_profiles')
          .select('id, role')
          .in('id', [...allowedUserIds])
          .neq('role', 'employee')
          .order('role')
        profiles = fallback.data
        profileError = fallback.error
      } else {
        profiles = res.data
        profileError = res.error
      }
    }

    if (profileError) {
      return reply.code(500).send({ error: profileError.message })
    }

    const visibleWh = canAccessAllWarehouses(admin)
      ? null
      : new Set(admin.warehouse_ids)

    const members = (profiles ?? []).map(p => ({
      id: p.id as string,
      role: (p.is_super_admin ? 'super_admin' : p.role) as string,
      display_name: (p.display_name as string | null) ?? null,
      email: (p.email as string | null) ?? null,
      is_super_admin: Boolean(p.is_super_admin) || p.role === 'super_admin',
      warehouses: allMemberships
        .filter(m => m.user_id === p.id)
        .filter(m => !visibleWh || visibleWh.has(m.warehouse_id as string))
        .map(m => ({
          warehouse_id: m.warehouse_id,
          role: m.role,
          warehouse: m.warehouses,
        })),
    }))

    return { members, setupRequired: false }
  })

  /** Create admin/manager login (Supabase Auth + profile + company membership + optional warehouse). */
  app.post('/api/admin/team/users', {
    preHandler: [app.authenticateAdmin, app.requirePermission('users:manage')],
  }, async (req, reply) => {
    const schema = z.object({
      email: z.string().email(),
      password: z.string().min(6),
      display_name: z.string().optional().nullable(),
      role: z.enum(COMPANY_ROLES),
      warehouse_id: z.string().uuid().optional().nullable(),
      warehouse_role: z.enum(['owner', 'admin', 'manager', 'viewer']).optional(),
    })
    const parsed = schema.safeParse(req.body)
    if (!parsed.success) {
      return reply.code(400).send({ error: 'email, password (min 6), and role required' })
    }

    const body = parsed.data
    const admin = req.admin!
    if (body.warehouse_id && !assertWarehouseAccess(req, reply, body.warehouse_id)) return

    const db = getDb()
    const email = body.email.trim().toLowerCase()

    // Resolve company scope for P1-C07 (membership before warehouse assignment)
    let companyId = admin.company_id ?? null
    if (body.warehouse_id) {
      const whCo = await resolveWarehouseCompanyId(db, body.warehouse_id)
      if (whCo.error === 'Warehouse not found') {
        return reply.code(404).send({ error: 'Warehouse not found' })
      }
      if (whCo.error) {
        return reply.code(500).send({ error: whCo.error })
      }
      if (whCo.companyId) {
        if (companyId && whCo.companyId !== companyId) {
          return reply.code(403).send({ error: 'Forbidden — warehouse belongs to another company' })
        }
        companyId = whCo.companyId
      }
    }

    if (!companyId && (env.TENANT_MODE || admin.company_ids.length > 0)) {
      return reply.code(400).send({
        error: 'No active company on this session. Select a company workspace and try again.',
      })
    }

    // Warehouse assignment always needs a company id under P1-C07 — fail before creating Auth.
    if (body.warehouse_id && !companyId) {
      return reply.code(400).send({
        error: 'This site is not linked to a company yet. Open Company & sites, confirm the site belongs to your company, then try again.',
      })
    }

    const { data: created, error: authErr } = await db.auth.admin.createUser({
      email,
      password: body.password,
      email_confirm: true,
      user_metadata: {
        display_name: body.display_name?.trim() || null,
        role: body.role,
      },
    })

    if (authErr || !created.user) {
      const msg = authErr?.message || 'Failed to create auth user'
      if (/already|registered|exists/i.test(msg)) {
        return reply.code(400).send({ error: 'This email is already registered' })
      }
      return reply.code(400).send({ error: msg })
    }

    const userId = created.user.id
    const profileRow: Record<string, unknown> = {
      id: userId,
      role: body.role,
      email,
      display_name: body.display_name?.trim() || null,
      is_active: true,
      is_super_admin: false,
    }

    let { error: profileErr } = await db.from('user_profiles').upsert(profileRow)
    if (profileErr && /column .* does not exist|display_name|is_super_admin|is_active|email/i.test(profileErr.message)) {
      const retry = await db.from('user_profiles').upsert({ id: userId, role: body.role })
      profileErr = retry.error
    }

    if (profileErr) {
      await cleanupCreatedUser(db, userId)
      if (isMissingRelation(profileErr.message)) {
        return reply.code(400).send({
          error: 'user_profiles missing. Run docs/schema/compat-legacy-db.sql in Supabase.',
          setupRequired: true,
        })
      }
      return reply.code(500).send({ error: profileErr.message })
    }

    if (companyId) {
      const companyOk = await ensureActiveCompanyMembership(db, {
        userId,
        companyId,
        role: body.role,
      })
      if (!companyOk.ok) {
        await cleanupCreatedUser(db, userId)
        return reply.code(500).send({ error: companyOk.error })
      }
    }

    if (body.warehouse_id) {
      const whRole = body.warehouse_role ?? (body.role === 'viewer' ? 'viewer' : body.role === 'manager' ? 'manager' : 'admin')
      const { error: memErr } = await db.from('warehouse_members').upsert({
        warehouse_id: body.warehouse_id,
        user_id: userId,
        role: whRole,
      }, { onConflict: 'warehouse_id,user_id' })
      if (memErr) {
        await cleanupCreatedUser(db, userId)
        if (/P1-C07/i.test(memErr.message)) {
          return reply.code(400).send({
            error: 'Could not assign the site — company membership is required first. Retry after confirming your company workspace.',
          })
        }
        return reply.code(500).send({ error: memErr.message })
      }
    }

    return {
      success: true,
      user: {
        id: userId,
        email,
        role: body.role,
        display_name: body.display_name?.trim() || null,
      },
    }
  })

  /** Update profile / optional password — company roles only (never platform super_admin). */
  app.patch('/api/admin/team/users/:id', {
    preHandler: [app.authenticateAdmin, app.requirePermission('users:manage')],
  }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const schema = z.object({
      display_name: z.string().optional().nullable(),
      role: z.enum(COMPANY_ROLES).optional(),
      password: z.string().min(6).optional().nullable(),
      is_active: z.boolean().optional(),
    })
    const parsed = schema.safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: 'Check the user details and try again.' })

    const body = parsed.data
    const db = getDb()
    const admin = req.admin!

    if (!admin.company_id) {
      return reply.code(403).send({ error: 'Select a company first. Team updates are company-scoped.' })
    }

    const { data: target } = await db
      .from('user_profiles')
      .select('id, role, is_super_admin')
      .eq('id', id)
      .maybeSingle()
    if (!target) return reply.code(404).send({ error: 'User not found' })

    const targetIsPlatform = Boolean(target.is_super_admin) || target.role === 'super_admin'
    if (targetIsPlatform && !admin.is_super_admin) {
      return reply.code(403).send({ error: 'Cannot modify a platform administrator' })
    }

    const { data: membership, error: memErr } = await db
      .from('company_members')
      .select('user_id, company_id, role, is_active')
      .eq('user_id', id)
      .eq('company_id', admin.company_id)
      .maybeSingle()
    if (memErr) return reply.code(503).send({ error: 'Could not verify company membership.' })
    if (!membership && id !== admin.id) {
      return reply.code(403).send({ error: 'User is not a member of this company' })
    }

    if (!canAccessAllWarehouses(admin)) {
      const { data: shared } = await db
        .from('warehouse_members')
        .select('warehouse_id')
        .eq('user_id', id)
        .in('warehouse_id', admin.warehouse_ids)
      if (id !== admin.id && (!shared || shared.length === 0)) {
        return reply.code(403).send({ error: 'User is not in your warehouses' })
      }
    }

    const { data: otherMemberships, error: otherErr } = await db
      .from('company_members')
      .select('company_id, is_active')
      .eq('user_id', id)
    if (otherErr) return reply.code(503).send({ error: 'Could not verify company membership.' })
    const otherCompanies = (otherMemberships ?? []).filter(row =>
      row.company_id !== admin.company_id && row.is_active !== false)

    if (body.password && otherCompanies.length) {
      return reply.code(403).send({
        error: 'This account belongs to another company. Password reset is not available here.',
      })
    }
    if (body.display_name !== undefined && otherCompanies.length) {
      return reply.code(403).send({
        error: 'This account belongs to another company. Profile details cannot be changed here.',
      })
    }
    if (body.role && membership?.is_active === false && body.is_active !== true) {
      return reply.code(409).send({
        error: 'This member is suspended in the selected company. Reactivate them before changing the role.',
      })
    }
    if (body.role && !admin.is_super_admin) {
      const actorRole = admin.company_role || ''
      if (!canAssignRole(actorRole, body.role)) {
        return reply.code(403).send({ error: 'You cannot assign that role.' })
      }
    }

    if (body.is_active !== undefined) {
      const { error: activeErr } = await db.from('company_members')
        .update({ is_active: body.is_active })
        .eq('user_id', id)
        .eq('company_id', admin.company_id)
      if (activeErr) return reply.code(500).send({ error: 'Could not update company access.' })
    }

    if (body.display_name !== undefined) {
      const { error } = await db.from('user_profiles').update({ display_name: body.display_name }).eq('id', id)
      if (error) return reply.code(500).send({ error: error.message })
    }

    if (body.role) {
      const membershipWrite = await ensureActiveCompanyMembership(db, {
        userId: id,
        companyId: admin.company_id,
        role: body.role,
      })
      if (!membershipWrite.ok) {
        return reply.code(membershipWrite.status ?? 503).send({ error: membershipWrite.error })
      }
    }

    if (body.password) {
      const { error: pwErr } = await db.auth.admin.updateUserById(id, { password: body.password })
      if (pwErr) {
        return reply.code(503).send({
          error: 'Company membership was updated, but the password change failed. Retry the password reset.',
        })
      }
    }

    return { success: true, scope: 'company', company_id: admin.company_id }
  })

  app.delete('/api/admin/team/users/:id', {
    preHandler: [app.authenticateAdmin, app.requirePermission('users:manage')],
  }, async (req, reply) => {
    const { id } = req.params as { id: string }
    if (id === req.admin!.id) {
      return reply.code(400).send({ error: 'You cannot delete your own account' })
    }

    const db = getDb()
    const admin = req.admin!
    const { data: target } = await db
      .from('user_profiles')
      .select('id, role, is_super_admin')
      .eq('id', id)
      .maybeSingle()
    if (!target) return reply.code(404).send({ error: 'User not found' })

    const targetIsSuper = Boolean(target.is_super_admin) || target.role === 'super_admin'
    if (targetIsSuper) {
      return reply.code(403).send({ error: 'Platform administrators cannot be deleted from company team APIs' })
    }

    if (!canAccessAllWarehouses(admin)) {
      const { data: shared } = await db
        .from('warehouse_members')
        .select('warehouse_id')
        .eq('user_id', id)
        .in('warehouse_id', admin.warehouse_ids)
      if (!shared || shared.length === 0) {
        return reply.code(403).send({ error: 'User is not in your warehouses' })
      }
    }

    if (!admin.company_id) {
      return reply.code(403).send({
        error: 'Select a company first. Removing a user from the workspace requires company context; global account deletion is not available here.',
      })
    }

    const { data: companyWarehouses, error: whErr } = await db
      .from('warehouses')
      .select('id')
      .eq('company_id', admin.company_id)
    if (whErr) return reply.code(500).send({ error: whErr.message })

    const warehouseIds = (companyWarehouses ?? []).map(w => w.id as string).filter(Boolean)
    if (warehouseIds.length > 0) {
      const { error: rmWh } = await db
        .from('warehouse_members')
        .delete()
        .eq('user_id', id)
        .in('warehouse_id', warehouseIds)
      if (rmWh) return reply.code(500).send({ error: rmWh.message })
    }

    const { error: rmCo } = await db
      .from('company_members')
      .delete()
      .eq('user_id', id)
      .eq('company_id', admin.company_id)
    if (rmCo) return reply.code(500).send({ error: rmCo.message })

    const { count: remaining, error: leftErr } = await db
      .from('company_members')
      .select('company_id', { count: 'exact', head: true })
      .eq('user_id', id)
    if (leftErr && !isMissingRelation(leftErr.message)) {
      return reply.code(500).send({ error: leftErr.message })
    }

    return {
      success: true,
      scope: 'company',
      removed_from_company_id: admin.company_id,
      memberships_remaining: remaining ?? 0,
      auth_preserved: true,
    }
  })

  app.post('/api/admin/team', {
    preHandler: [app.authenticateAdmin, app.requirePermission('users:manage')],
  }, async (req, reply) => {
    const schema = z.object({
      user_id: z.string().uuid(),
      warehouse_id: z.string().uuid(),
      role: z.enum(['owner', 'admin', 'manager', 'viewer']),
    })
    const parsed = schema.safeParse(req.body)
    if (!parsed.success) {
      return reply.code(400).send({ error: 'user_id, warehouse_id, role required' })
    }
    if (!assertWarehouseAccess(req, reply, parsed.data.warehouse_id)) return

    const db = getDb()
    const admin = req.admin!
    const { user_id, warehouse_id, role } = parsed.data

    const whCo = await resolveWarehouseCompanyId(db, warehouse_id)
    if (whCo.error === 'Warehouse not found') {
      return reply.code(404).send({ error: 'Warehouse not found' })
    }
    if (whCo.error) return reply.code(500).send({ error: whCo.error })

    const companyId = whCo.companyId ?? admin.company_id
    if (!companyId) {
      return reply.code(403).send({ error: 'Select a company first. Team updates are company-scoped.' })
    }
    if (admin.company_id && companyId !== admin.company_id) {
      return reply.code(403).send({ error: 'Forbidden — warehouse belongs to another company' })
    }
    const member = await requireActiveCompanyMember(db, user_id, companyId)
    if (!member.ok) return reply.code(member.status).send({ error: member.error })

    const { error } = await db
      .from('warehouse_members')
      .upsert({ user_id, warehouse_id, role }, { onConflict: 'warehouse_id,user_id' })

    if (error) {
      if (isMissingRelation(error.message)) {
        return reply.code(400).send({
          error: 'Run docs/schema/compat-legacy-db.sql in Supabase first.',
          setupRequired: true,
        })
      }
      if (/P1-C07/i.test(error.message)) {
        return reply.code(400).send({
          error: 'Could not assign the site — the user needs active company membership first.',
        })
      }
      return reply.code(500).send({ error: error.message })
    }
    return { success: true }
  })

  /** Company profile role only — platform elevation is forbidden here. */
  app.put('/api/admin/team', {
    preHandler: [app.authenticateAdmin, app.requirePermission('users:manage')],
  }, async (req, reply) => {
    const schema = z.object({
      user_id: z.string().uuid(),
      role: z.enum(COMPANY_ROLES),
    })
    const parsed = schema.safeParse(req.body)
    if (!parsed.success) {
      return reply.code(400).send({
        error: 'user_id and company role (admin|manager|viewer) required. Platform roles cannot be set here.',
      })
    }

    const admin = req.admin!
    if (!admin.company_id) {
      return reply.code(403).send({ error: 'Select a company first. Team updates are company-scoped.' })
    }
    if (!canAccessAllWarehouses(admin) && parsed.data.user_id !== admin.id) {
      const { data: shared } = await getDb()
        .from('warehouse_members')
        .select('warehouse_id')
        .eq('user_id', parsed.data.user_id)
        .in('warehouse_id', admin.warehouse_ids)
      if (!shared || shared.length === 0) {
        return reply.code(403).send({ error: 'User is not in your warehouses' })
      }
    }

    const { data: target } = await getDb()
      .from('user_profiles')
      .select('id, role, is_super_admin')
      .eq('id', parsed.data.user_id)
      .maybeSingle()
    if (!target) return reply.code(404).send({ error: 'User not found' })
    if (Boolean(target.is_super_admin) || target.role === 'super_admin') {
      return reply.code(403).send({ error: 'Cannot change platform administrator via company team API' })
    }

    const member = await requireActiveCompanyMember(getDb(), parsed.data.user_id, admin.company_id)
    if (!member.ok) return reply.code(member.status).send({ error: member.error })
    if (!admin.is_super_admin && !canAssignRole(admin.company_role || '', parsed.data.role)) {
      return reply.code(403).send({ error: 'You cannot assign that role.' })
    }

    const membershipWrite = await ensureActiveCompanyMembership(getDb(), {
      userId: parsed.data.user_id,
      companyId: admin.company_id,
      role: parsed.data.role,
    })
    if (!membershipWrite.ok) {
      return reply.code(membershipWrite.status ?? 503).send({ error: membershipWrite.error })
    }

    return { success: true, scope: 'company', company_id: admin.company_id }
  })

  app.delete('/api/admin/team', {
    preHandler: [app.authenticateAdmin, app.requirePermission('users:manage')],
  }, async (req, reply) => {
    const schema = z.object({
      user_id: z.string().uuid(),
      warehouse_id: z.string().uuid(),
    })
    const parsed = schema.safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: 'user_id and warehouse_id required' })
    if (!assertWarehouseAccess(req, reply, parsed.data.warehouse_id)) return

    const admin = req.admin!
    const db = getDb()
    const whCo = await resolveWarehouseCompanyId(db, parsed.data.warehouse_id)
    if (whCo.error === 'Warehouse not found') {
      return reply.code(404).send({ error: 'Warehouse not found' })
    }
    if (whCo.error) return reply.code(500).send({ error: whCo.error })
    if (admin.company_id && whCo.companyId && whCo.companyId !== admin.company_id) {
      return reply.code(403).send({ error: 'Forbidden — warehouse belongs to another company' })
    }

    const { error } = await db
      .from('warehouse_members')
      .delete()
      .eq('user_id', parsed.data.user_id)
      .eq('warehouse_id', parsed.data.warehouse_id)

    if (error) return reply.code(500).send({ error: error.message })
    return { success: true }
  })

  /** Read-only: Auth / profile rows missing expected membership (no deletes). */
  app.get('/api/admin/team/auth-orphans', {
    preHandler: [app.authenticateAdmin, app.requirePermission('users:manage')],
  }, async (req, reply) => {
    const admin = req.admin!
    const db = getDb()

    type Row = {
      id: string
      email: string | null
      display_name: string | null
      kind: 'auth_without_profile' | 'profile_without_membership' | 'warehouse_without_company'
      detail: string
    }
    const rows: Row[] = []

    if (!admin.is_super_admin && !admin.company_id) {
      return reply.code(403).send({ error: 'Select a company first.' })
    }

    const companyWarehouses = admin.is_super_admin
      ? null
      : await db.from('warehouses').select('id').eq('company_id', admin.company_id!)
    if (companyWarehouses?.error) return reply.code(503).send({ error: 'Could not verify company sites.' })
    const companyWarehouseIds = (companyWarehouses?.data ?? []).map(row => row.id as string)

    const [{ data: companyMem, error: cErr }, { data: whMem, error: wErr }] = await Promise.all([
      admin.is_super_admin
        ? db.from('company_members').select('user_id, company_id, is_active')
        : db.from('company_members').select('user_id, company_id, is_active').eq('company_id', admin.company_id!),
      admin.is_super_admin
        ? db.from('warehouse_members').select('user_id, warehouse_id')
        : companyWarehouseIds.length
          ? db.from('warehouse_members').select('user_id, warehouse_id').in('warehouse_id', companyWarehouseIds)
          : Promise.resolve({ data: [] as Array<{ user_id: string; warehouse_id: string }>, error: null }),
    ])

    if (cErr && !isMissingRelation(cErr.message)) return reply.code(500).send({ error: cErr.message })
    if (wErr) return reply.code(500).send({ error: wErr.message })

    const scopedUserIds = [...new Set([
      ...(companyMem ?? []).map(m => m.user_id as string),
      ...(whMem ?? []).map(m => m.user_id as string),
    ])]
    const profileQuery = db.from('user_profiles').select('id, email, display_name, role, is_active')
    const { data: profiles, error: pErr } = admin.is_super_admin
      ? await profileQuery
      : scopedUserIds.length
        ? await profileQuery.in('id', scopedUserIds)
        : { data: [], error: null }
    if (pErr) return reply.code(500).send({ error: pErr.message })

    const activeCompanyUsers = new Set(
      (companyMem ?? []).filter(m => m.is_active !== false).map(m => m.user_id as string),
    )
    const warehouseUsers = new Set((whMem ?? []).map(m => m.user_id as string))
    const profileIds = new Set((profiles ?? []).map(p => p.id as string))

    for (const p of profiles ?? []) {
      if (p.role === 'super_admin' || p.is_active === false) continue
      const id = p.id as string
      const inCompany = activeCompanyUsers.has(id)
      const inWarehouse = warehouseUsers.has(id)
      if (admin.is_super_admin && !inCompany && !inWarehouse) {
        rows.push({
          id,
          email: (p.email as string | null) ?? null,
          display_name: (p.display_name as string | null) ?? null,
          kind: 'profile_without_membership',
          detail: 'user_profiles row exists but no active company or site membership',
        })
      } else if (inWarehouse && !inCompany) {
        rows.push({
          id,
          email: (p.email as string | null) ?? null,
          display_name: (p.display_name as string | null) ?? null,
          kind: 'warehouse_without_company',
          detail: 'Site membership without active company membership (P1-C07 risk)',
        })
      }
    }

    if (admin.is_super_admin) {
      let page = 1
      for (let scanned = 0; scanned < 2000; scanned += 200) {
        const { data: authPage, error: authErr } = await db.auth.admin.listUsers({ page, perPage: 200 })
        if (authErr) {
          req.log.warn({ err: authErr.message }, 'auth orphan scan skipped')
          break
        }
        for (const u of authPage.users ?? []) {
          if (!profileIds.has(u.id)) {
            rows.push({
              id: u.id,
              email: u.email ?? null,
              display_name: null,
              kind: 'auth_without_profile',
              detail: 'Supabase Auth user without user_profiles row',
            })
          }
        }
        if ((authPage.users ?? []).length < 200) break
        page += 1
      }
    }

    return {
      orphans: rows.sort((a, b) => (a.email ?? '').localeCompare(b.email ?? '')),
      count: rows.length,
      read_only: true,
    }
  })
}
