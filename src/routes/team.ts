import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import { env } from '../config.js'
import { getDb } from '../db/supabase.js'
import {
  userIdsSharingCompanies,
  userIdsSharingWarehouses,
} from '../lib/tenant-auth.js'
import { assertWarehouseAccess, canAccessAllWarehouses } from '../lib/warehouse-scope.js'

function isMissingRelation(message: string) {
  return /relation .* does not exist|Could not find the table|column .* does not exist/i.test(message)
}

const COMPANY_ROLES = ['admin', 'manager', 'viewer'] as const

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

  /** Create admin/manager login (Supabase Auth + user_profiles + optional warehouse). */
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
    if (body.warehouse_id && !assertWarehouseAccess(req, reply, body.warehouse_id)) return

    const db = getDb()
    const email = body.email.trim().toLowerCase()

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
      await db.auth.admin.deleteUser(userId).catch(() => undefined)
      if (isMissingRelation(profileErr.message)) {
        return reply.code(400).send({
          error: 'user_profiles missing. Run docs/schema/compat-legacy-db.sql in Supabase.',
          setupRequired: true,
        })
      }
      return reply.code(500).send({ error: profileErr.message })
    }

    if (body.warehouse_id) {
      const whRole = body.warehouse_role ?? (body.role === 'viewer' ? 'viewer' : body.role === 'manager' ? 'manager' : 'admin')
      const { error: memErr } = await db.from('warehouse_members').upsert({
        warehouse_id: body.warehouse_id,
        user_id: userId,
        role: whRole,
      }, { onConflict: 'warehouse_id,user_id' })
      if (memErr) {
        await db.auth.admin.deleteUser(userId).catch(() => undefined)
        await db.from('user_profiles').delete().eq('id', userId)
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
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() })

    const body = parsed.data
    const db = getDb()
    const admin = req.admin!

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

    // Target must share a warehouse with caller (unless platform admin)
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

    if (body.password) {
      const { error: pwErr } = await db.auth.admin.updateUserById(id, { password: body.password })
      if (pwErr) return reply.code(400).send({ error: pwErr.message })
    }

    const patch: Record<string, unknown> = {}
    if (body.display_name !== undefined) patch.display_name = body.display_name
    if (body.is_active !== undefined) patch.is_active = body.is_active
    if (body.role) {
      patch.role = body.role
      patch.is_super_admin = false
    }

    if (Object.keys(patch).length) {
      let { error } = await db.from('user_profiles').update(patch).eq('id', id)
      if (error && /column .* does not exist/i.test(error.message)) {
        const minimal: Record<string, unknown> = {}
        if (body.role) minimal.role = body.role
        if (body.display_name !== undefined) minimal.display_name = body.display_name
        const retry = await db.from('user_profiles').update(minimal).eq('id', id)
        error = retry.error
      }
      if (error) return reply.code(500).send({ error: error.message })
    }

    return { success: true }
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

    await db.from('warehouse_members').delete().eq('user_id', id)
    await db.from('user_profiles').delete().eq('id', id)
    const { error } = await db.auth.admin.deleteUser(id)
    if (error) {
      return reply.code(400).send({
        error: `Profile removed, but Auth delete failed: ${error.message}`,
      })
    }
    return { success: true }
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

    const { error } = await getDb()
      .from('warehouse_members')
      .upsert(parsed.data, { onConflict: 'warehouse_id,user_id' })

    if (error) {
      if (isMissingRelation(error.message)) {
        return reply.code(400).send({
          error: 'Run docs/schema/compat-legacy-db.sql in Supabase first.',
          setupRequired: true,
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

    let { error } = await getDb()
      .from('user_profiles')
      .update({ role: parsed.data.role, is_super_admin: false })
      .eq('id', parsed.data.user_id)

    if (error && /is_super_admin|column .* does not exist/i.test(error.message)) {
      const retry = await getDb()
        .from('user_profiles')
        .update({ role: parsed.data.role })
        .eq('id', parsed.data.user_id)
      error = retry.error
    }

    if (error) return reply.code(500).send({ error: error.message })
    return { success: true }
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

    const { error } = await getDb()
      .from('warehouse_members')
      .delete()
      .eq('user_id', parsed.data.user_id)
      .eq('warehouse_id', parsed.data.warehouse_id)

    if (error) return reply.code(500).send({ error: error.message })
    return { success: true }
  })
}
