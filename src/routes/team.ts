import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import { getDb } from '../db/supabase.js'

function isMissingRelation(message: string) {
  return /relation .* does not exist|Could not find the table|column .* does not exist/i.test(message)
}

export const teamRoutes: FastifyPluginAsync = async (app) => {
  app.get('/api/admin/team', {
    preHandler: [app.authenticateAdmin, app.requirePermission('users:manage')],
  }, async (_req, reply) => {
    const db = getDb()

    // Legacy-safe select: id + role always; optional columns if present
    let profiles: Array<Record<string, unknown>> | null = null
    let profileError: { message: string } | null = null

    {
      const res = await db
        .from('user_profiles')
        .select('id, role, display_name, email, is_super_admin, is_active')
        .neq('role', 'employee')
        .order('role')
      if (res.error && isMissingRelation(res.error.message)) {
        const fallback = await db
          .from('user_profiles')
          .select('id, role')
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

    const { data: memberships, error: memErr } = await db
      .from('warehouse_members')
      .select('user_id, warehouse_id, role, warehouses(id, name, code)')

    if (memErr && isMissingRelation(memErr.message)) {
      return {
        members: (profiles ?? []).map(p => ({
          id: p.id,
          role: p.role,
          display_name: p.display_name ?? null,
          email: p.email ?? null,
          is_super_admin: Boolean(p.is_super_admin) || p.role === 'super_admin',
          warehouses: [],
        })),
        setupRequired: true,
        message: memErr.message,
      }
    }
    if (memErr) return reply.code(500).send({ error: memErr.message })

    const members = (profiles ?? []).map(p => ({
      id: p.id as string,
      role: (p.is_super_admin ? 'super_admin' : p.role) as string,
      display_name: (p.display_name as string | null) ?? null,
      email: (p.email as string | null) ?? null,
      is_super_admin: Boolean(p.is_super_admin) || p.role === 'super_admin',
      warehouses: (memberships ?? [])
        .filter(m => m.user_id === p.id)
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
      role: z.enum(['admin', 'manager', 'viewer']),
      warehouse_id: z.string().uuid().optional().nullable(),
      warehouse_role: z.enum(['owner', 'admin', 'manager', 'viewer']).optional(),
    })
    const parsed = schema.safeParse(req.body)
    if (!parsed.success) {
      return reply.code(400).send({ error: 'email, password (min 6), and role required' })
    }

    const body = parsed.data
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
      // Roll back auth user if profile insert fails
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
        user_id: userId,
        warehouse_id: body.warehouse_id,
        role: whRole,
      }, { onConflict: 'warehouse_id,user_id' })
      if (memErr && !isMissingRelation(memErr.message)) {
        return reply.code(500).send({
          error: `User created, but warehouse assign failed: ${memErr.message}`,
          user: { id: userId, email, role: body.role },
        })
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

  /** Update profile / optional password reset for a team user. */
  app.patch('/api/admin/team/users/:id', {
    preHandler: [app.authenticateAdmin, app.requirePermission('users:manage')],
  }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const schema = z.object({
      display_name: z.string().optional().nullable(),
      role: z.enum(['admin', 'manager', 'viewer', 'super_admin']).optional(),
      password: z.string().min(6).optional().nullable(),
      is_active: z.boolean().optional(),
    })
    const parsed = schema.safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() })

    const body = parsed.data
    const db = getDb()

    if (body.password) {
      const { error: pwErr } = await db.auth.admin.updateUserById(id, { password: body.password })
      if (pwErr) return reply.code(400).send({ error: pwErr.message })
    }

    const patch: Record<string, unknown> = {}
    if (body.display_name !== undefined) patch.display_name = body.display_name
    if (body.is_active !== undefined) patch.is_active = body.is_active
    if (body.role) {
      patch.role = body.role === 'super_admin' ? 'admin' : body.role
      patch.is_super_admin = body.role === 'super_admin'
    }

    if (Object.keys(patch).length) {
      let { error } = await db.from('user_profiles').update(patch).eq('id', id)
      if (error && /column .* does not exist/i.test(error.message)) {
        const minimal: Record<string, unknown> = {}
        if (body.role) minimal.role = body.role === 'super_admin' ? 'super_admin' : body.role
        if (body.display_name !== undefined) minimal.display_name = body.display_name
        const retry = await db.from('user_profiles').update(minimal).eq('id', id)
        error = retry.error
      }
      if (error) return reply.code(500).send({ error: error.message })
    }

    return { success: true }
  })

  /** Soft-deactivate profile + delete Auth user (cannot delete yourself). */
  app.delete('/api/admin/team/users/:id', {
    preHandler: [app.authenticateAdmin, app.requirePermission('users:manage')],
  }, async (req, reply) => {
    const { id } = req.params as { id: string }
    if (id === req.admin!.id) {
      return reply.code(400).send({ error: 'You cannot delete your own account' })
    }

    const db = getDb()
    const { data: target } = await db
      .from('user_profiles')
      .select('id, role, is_super_admin')
      .eq('id', id)
      .maybeSingle()
    if (!target) return reply.code(404).send({ error: 'User not found' })

    const targetIsSuper = Boolean(target.is_super_admin) || target.role === 'super_admin'
    if (targetIsSuper && !req.admin!.is_super_admin) {
      return reply.code(403).send({ error: 'Only a super admin can delete another super admin' })
    }
    if (targetIsSuper) {
      const { data: supers } = await db
        .from('user_profiles')
        .select('id, role, is_super_admin')
        .neq('role', 'employee')
      const superCount = (supers ?? []).filter(p =>
        Boolean(p.is_super_admin) || p.role === 'super_admin',
      ).length
      if (superCount <= 1) {
        return reply.code(400).send({ error: 'Cannot delete the last super admin' })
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

  app.put('/api/admin/team', {
    preHandler: [app.authenticateAdmin, app.requirePermission('users:manage')],
  }, async (req, reply) => {
    const schema = z.object({
      user_id: z.string().uuid(),
      role: z.enum(['super_admin', 'admin', 'manager', 'viewer']),
    })
    const parsed = schema.safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: 'user_id and role required' })

    const update: Record<string, unknown> = {
      role: parsed.data.role === 'super_admin' ? 'admin' : parsed.data.role,
    }
    // Try with is_super_admin; fallback to role-only on missing column
    let { error } = await getDb()
      .from('user_profiles')
      .update({ ...update, is_super_admin: parsed.data.role === 'super_admin' })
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

    const { error } = await getDb()
      .from('warehouse_members')
      .delete()
      .eq('user_id', parsed.data.user_id)
      .eq('warehouse_id', parsed.data.warehouse_id)

    if (error) return reply.code(500).send({ error: error.message })
    return { success: true }
  })
}
