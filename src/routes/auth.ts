import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import { env } from '../config.js'
import { registrationAllowed } from '../lib/registration.js'
import { getDb } from '../db/supabase.js'
import { verifyAdminToken } from '../lib/admin-jwt.js'
import { signEmpToken, verifyEmpToken } from '../lib/emp-jwt.js'
import { permissionsFor } from '../lib/permissions.js'
import { effectiveAdminRole } from '../lib/effective-admin-role.js'
import { resolveRequestedCompanyId } from '../lib/tenant-auth.js'
import { ensureAdminUserProfile } from '../lib/bootstrap-profile.js'
import { hashPin, isPinHashed, isValidPinFormat, normalizePinInput, verifyPin } from '../lib/pin.js'
import { employeePortalOpen } from '../lib/employee-portal.js'
import {
  bumpEmployeeTokenVersion,
  employeeTokenVersionMatches,
  loadEmployeeTokenVersion,
} from '../lib/employee-session.js'
import { googleAvatarFromMetadata, missingAvatarColumn, signedAvatarUrl } from '../lib/profile-avatars.js'

const loginSchema = z.object({
  emp_code: z.string().min(1).max(32),
  pin: z.union([z.string(), z.number()]),
  company_id: z.string().uuid().optional(),
})

const employeeLoginSelect =
  'id, emp_code, name, login_pin, is_active, monthly_salary, per_day_rate, warehouse_id, company_id, exit_date, last_working_day, warehouses(id, code, name)'

function bearer(req: { headers: { authorization?: string } }): string | null {
  const h = req.headers.authorization
  if (!h?.startsWith('Bearer ')) return null
  return h.slice(7).trim() || null
}

export const authRoutes: FastifyPluginAsync = async (app) => {
  app.get('/api/auth/capabilities', async () => ({
    registration: !env.BLOCK_SIGNUP_UI,
    publicRegistration: env.PUBLIC_REGISTRATION,
    devRegistration: env.NODE_ENV === 'development' && env.DEV_REGISTRATION,
    phone: env.AUTH_PHONE_ENABLED,
    google: true,
  }))

  /**
   * Phase 2 — password recovery (Supabase email). Requires SMTP configured in Supabase.
   * Does not reveal whether the email exists.
   */
  app.post('/api/auth/forgot-password', {
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const parsed = z.object({
      email: z.string().email(),
      redirectTo: z.string().url().optional(),
    }).safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: 'Valid email required' })

    const db = getDb()
    const redirectTo = parsed.data.redirectTo
    const { error } = await db.auth.resetPasswordForEmail(parsed.data.email.toLowerCase(), {
      redirectTo,
    })
    if (error) {
      // Still return generic success to avoid account enumeration, but log server-side
      req.log.warn({ err: error.message }, 'forgot-password provider error')
    }
    return { ok: true, message: 'If an account exists, a reset email has been sent.' }
  })

  app.post('/api/auth/employee/login', {
    config: {
      rateLimit: { max: 20, timeWindow: '1 minute' },
    },
  }, async (req, reply) => {
    const parsed = loginSchema.safeParse(req.body)
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Invalid emp_code or pin' })
    }
    const { emp_code, company_id } = parsed.data
    const pin = normalizePinInput(parsed.data.pin)
    if (!isValidPinFormat(pin)) {
      return reply.code(400).send({ error: 'PIN must be 4–6 digits' })
    }

    const db = getDb()
    const code = emp_code.trim()
    let emp: Record<string, unknown> | null = null

    if (env.TENANT_MODE) {
      const { data, error } = await db
        .from('employees')
        .select(employeeLoginSelect)
        .eq('emp_code', code)
      if (error) return reply.code(500).send({ error: error.message })
      let matches = (data ?? []).filter(row => row.login_pin && employeePortalOpen(row))
      if (company_id) matches = matches.filter(row => row.company_id === company_id)
      if (matches.length > 1) {
        return reply.code(409).send({
          error: 'Employee code is used in more than one company. Sign in with your company-specific link or contact an administrator.',
        })
      }
      if (matches.length !== 1) return reply.code(401).send({ error: 'Invalid credentials' })
      emp = matches[0] as Record<string, unknown>
    } else {
      const { data, error } = await db
        .from('employees')
        .select(employeeLoginSelect)
        .eq('emp_code', code)
        .maybeSingle()
      if (error) return reply.code(500).send({ error: error.message })
      if (!data || !employeePortalOpen(data) || !data.login_pin) {
        return reply.code(401).send({ error: 'Invalid credentials' })
      }
      emp = data as Record<string, unknown>
    }

    const loginPin = String(emp.login_pin)
    const ok = await verifyPin(pin, loginPin)
    if (!ok) return reply.code(401).send({ error: 'Invalid credentials' })

    const empId = String(emp.id)
    // Upgrade legacy plaintext PIN → bcrypt hash when column allows TEXT
    if (loginPin && !isPinHashed(loginPin)) {
      try {
        const hashed = await hashPin(pin)
        await db.from('employees').update({ login_pin: hashed }).eq('id', empId)
      } catch {
        /* ignore if column still too short — run compat SQL */
      }
    }

    const session = await loadEmployeeTokenVersion(empId)
    if (session.error) return reply.code(503).send({ error: 'Could not start the employee session.' })
    const token = await signEmpToken({
      emp_id: empId,
      emp_code: String(emp.emp_code),
      ...(session.present ? { ver: session.version } : {}),
    })
    const wh = Array.isArray(emp.warehouses) ? emp.warehouses[0] : emp.warehouses
    return {
      token,
      employee: {
        id: empId,
        emp_code: emp.emp_code,
        name: emp.name,
        monthly_salary: emp.monthly_salary,
        per_day_rate: emp.per_day_rate,
        company_id: emp.company_id ?? null,
        warehouse: wh ?? null,
        warehouse_name: (wh as { name?: string } | null)?.name ?? null,
      },
    }
  })

  app.post('/api/auth/employee/refresh', {
    config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const token = bearer(req)
    if (!token) return reply.code(401).send({ error: 'Unauthorized' })
    try {
      const payload = await verifyEmpToken(token)
      const { data: emp, error } = await getDb()
        .from('employees')
        .select('id, emp_code, is_active, exit_date, last_working_day')
        .eq('id', payload.emp_id)
        .maybeSingle()
      if (error) return reply.code(503).send({ error: 'Could not verify the employee session.' })
      if (!emp || !employeePortalOpen(emp)) return reply.code(401).send({ error: 'Invalid credentials' })
      const session = await loadEmployeeTokenVersion(String(emp.id))
      if (session.error) return reply.code(503).send({ error: 'Could not verify the employee session.' })
      if (!employeeTokenVersionMatches(payload.ver, session.version, session.present)) {
        return reply.code(401).send({ error: 'Unauthorized' })
      }
      return {
        token: await signEmpToken({
          emp_id: String(emp.id),
          emp_code: String(emp.emp_code),
          ...(session.present ? { ver: session.version } : {}),
        }),
      }
    } catch {
      return reply.code(401).send({ error: 'Unauthorized' })
    }
  })

  app.post('/api/auth/employee/logout', {
    config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const token = bearer(req)
    if (!token) return reply.code(401).send({ error: 'Unauthorized' })
    try {
      const payload = await verifyEmpToken(token)
      const session = await loadEmployeeTokenVersion(payload.emp_id)
      if (session.error) return reply.code(503).send({ error: 'Could not end the employee session.' })
      if (session.present && !employeeTokenVersionMatches(payload.ver, session.version, true)) {
        return { ok: true }
      }
      if (!session.present) {
        return reply.code(503).send({ error: 'Could not end the employee session.' })
      }
      const bumped = await bumpEmployeeTokenVersion(payload.emp_id)
      if (bumped.error || !bumped.present) return reply.code(503).send({ error: 'Could not end the employee session.' })
      return { ok: true }
    } catch {
      return reply.code(401).send({ error: 'Unauthorized' })
    }
  })

  app.get('/api/auth/me', async (req, reply) => {
    const token = bearer(req)
    if (!token) return reply.code(401).send({ error: 'Unauthorized' })

    // Employee JWT (HS256)
    try {
      const payload = await verifyEmpToken(token)
      let empQ = await getDb()
        .from('employees')
        .select('id, emp_code, name, is_active, warehouse_id, company_id, exit_date, last_working_day, avatar_storage_path, warehouses(id, code, name)')
        .eq('id', payload.emp_id)
        .maybeSingle()
      if (empQ.error && missingAvatarColumn(empQ.error.message)) {
        empQ = await getDb()
          .from('employees')
          .select('id, emp_code, name, is_active, warehouse_id, company_id, exit_date, last_working_day, warehouses(id, code, name)')
          .eq('id', payload.emp_id)
          .maybeSingle()
      }
      const emp = empQ.data
      if (!empQ.error && emp && employeePortalOpen(emp)) {
        const session = await loadEmployeeTokenVersion(String(emp.id))
        if (session.error || !employeeTokenVersionMatches(payload.ver, session.version, session.present)) {
          return reply.code(401).send({ error: 'Unauthorized' })
        }
        const wh = Array.isArray(emp.warehouses) ? emp.warehouses[0] : emp.warehouses
        const avatarPath = (emp as { avatar_storage_path?: string | null }).avatar_storage_path
        const companyId = (emp.company_id as string | null) ?? null
        return {
          type: 'employee' as const,
          user: {
            id: emp.id,
            emp_code: emp.emp_code,
            name: emp.name,
            role: 'employee' as const,
            company_id: companyId,
            warehouse: wh ?? null,
            warehouse_name: wh?.name ?? null,
            avatar_url: await signedAvatarUrl(avatarPath, {
              kind: 'employee',
              employeeId: String(emp.id),
              companyId: companyId ?? '',
            }),
          },
        }
      }
    } catch {
      /* try admin */
    }

    try {
      const payload = await verifyAdminToken(token)
      let profileQ = await getDb()
        .from('user_profiles')
        .select('id, role, display_name, is_super_admin, is_active, email, avatar_storage_path')
        .eq('id', payload.sub)
        .maybeSingle()
      if (profileQ.error && missingAvatarColumn(profileQ.error.message)) {
        profileQ = await getDb()
          .from('user_profiles')
          .select('id, role, display_name, is_super_admin, is_active, email')
          .eq('id', payload.sub)
          .maybeSingle()
      }
      const { data: profile, error } = profileQ

      if (error) return reply.code(500).send({ error: error.message })
      if (!profile) {
        return reply.code(403).send({ error: 'Admin profile missing — create user_profiles row' })
      }
      if (profile.is_active === false) {
        return reply.code(403).send({ error: 'Account deactivated' })
      }

      const is_super_admin = Boolean(profile.is_super_admin) || profile.role === 'super_admin'
      const role = is_super_admin ? 'super_admin' : (profile.role || 'admin')
      if (role === 'employee') {
        return reply.code(403).send({ error: 'Forbidden — admin access required' })
      }

      let company_ids: string[] = []
      let company_id: string | null = null
      let company_role: string | null = null
      let company_name: string | null = null
      {
        const { data: cMem } = await getDb()
          .from('company_members')
          .select('company_id, role, is_active')
          .eq('user_id', profile.id)
          .eq('is_active', true)
        const members = cMem ?? []
        company_ids = members.map(m => m.company_id).filter(Boolean)
        if (company_ids.length) {
          const { data: cos } = await getDb().from('companies').select('id, status').in('id', company_ids)
          const active = new Set(
            (cos ?? []).filter(c => c.status === 'active' || c.status === 'trial').map(c => c.id as string),
          )
          company_ids = company_ids.filter(id => active.has(id))
        }
        const headerRaw = req.headers['x-company-id']
        const requested = typeof headerRaw === 'string' ? headerRaw.trim() : ''
        const resolved = resolveRequestedCompanyId(requested || undefined, company_ids, is_super_admin)
        if (!resolved.ok) return reply.code(403).send({ error: resolved.reason })
        company_id = resolved.companyId
        if (company_id) {
          const { data: selected } = await getDb().from('companies').select('id, name, status').eq('id', company_id).maybeSingle()
          if (!selected || (selected.status !== 'active' && selected.status !== 'trial')) {
            return reply.code(403).send({ error: 'Forbidden — company selection is invalid or stale' })
          }
          company_name = (selected.name as string | null) ?? null
          company_role = members.find(m => m.company_id === company_id)?.role ?? null
          if (!is_super_admin && !company_role) {
            return reply.code(403).send({ error: 'Forbidden — not a member of this company' })
          }
        }
      }

      const permissionRole = effectiveAdminRole(
        { is_super_admin, role, company_role, company_id },
        { tenantMode: env.TENANT_MODE },
      )

      const [{ data: authRow }, uploadedAvatar] = await Promise.all([
        getDb().auth.getUser(token),
        signedAvatarUrl((profile as { avatar_storage_path?: string | null }).avatar_storage_path, {
          kind: 'admin',
          userId: String(profile.id),
        }),
      ])

      let email_verified = false
      let auth_providers: string[] = []
      if (authRow.user) {
        email_verified = Boolean(authRow.user.email_confirmed_at)
        const identities = authRow.user.identities ?? []
        auth_providers = identities.map(i => i.provider).filter(Boolean)
        if (auth_providers.length === 0 && authRow.user.app_metadata?.provider) {
          auth_providers = [String(authRow.user.app_metadata.provider)]
        }
      }

      const googleAvatar = googleAvatarFromMetadata(authRow.user?.user_metadata as Record<string, unknown> | undefined)

      return {
        type: 'admin' as const,
        user: {
          id: profile.id,
          email: payload.email,
          email_verified,
          auth_providers,
          company_id,
          company_ids,
          company_role,
          company_name,
          role,
          display_name: (profile.display_name as string | null) ?? null,
          is_super_admin,
          permissions: permissionsFor(permissionRole),
          aal: typeof payload.aal === 'string' ? payload.aal : null,
          avatar_url: uploadedAvatar ?? googleAvatar,
          has_uploaded_avatar: Boolean((profile as { avatar_storage_path?: string | null }).avatar_storage_path),
        },
      }
    } catch {
      return reply.code(401).send({ error: 'Invalid token' })
    }
  })

  /**
   * Create minimal `user_profiles` for auth users who already exist in Auth.
   * Does NOT grant platform privileges. New self-serve tenants remain gated by
   * PUBLIC_REGISTRATION until isolation tests pass (invite-created users ok).
   */
  app.post('/api/auth/bootstrap-profile', {
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const token = bearer(req)
    if (!token) return reply.code(401).send({ error: 'Unauthorized' })

    let payload: Awaited<ReturnType<typeof verifyAdminToken>>
    try {
      payload = await verifyAdminToken(token)
    } catch {
      return reply.code(401).send({ error: 'Invalid token' })
    }

    if (env.BLOCK_SELF_SERVE_BOOTSTRAP && !registrationAllowed()) {
      const db = getDb()
      const { data: existing } = await db.from('user_profiles').select('id').eq('id', payload.sub).maybeSingle()
      if (!existing) {
        return reply.code(403).send({
          error: 'Self-serve registration is disabled on this server. Use an existing account or ask your company admin to add you.',
          code: 'PUBLIC_REGISTRATION_DISABLED',
        })
      }
    }

    const db = getDb()
    const { data: authData, error: authErr } = await db.auth.getUser(token)
    if (authErr || !authData.user || authData.user.id !== payload.sub) {
      return reply.code(401).send({ error: 'Could not load auth user' })
    }

    const u = authData.user
    const meta = u.user_metadata ?? {}
    const displayName = (meta.display_name ?? meta.full_name ?? meta.name ?? null) as string | null
    const email = u.email ?? payload.email ?? null
    const phone = u.phone ?? null

    const result = await ensureAdminUserProfile(db, {
      userId: payload.sub,
      email,
      displayName,
      phone,
    })
    if (!result.ok) {
      return reply.code(result.status).send({ error: result.error })
    }
    return { ok: true, created: result.created }
  })

  app.patch('/api/auth/profile', {
    config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const token = bearer(req)
    if (!token) return reply.code(401).send({ error: 'Unauthorized' })

    let payload: Awaited<ReturnType<typeof verifyAdminToken>>
    try {
      payload = await verifyAdminToken(token)
    } catch {
      return reply.code(401).send({ error: 'Invalid token' })
    }

    const parsed = z.object({
      display_name: z.string().min(1).max(120),
    }).safeParse(req.body)
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Display name must be 1–120 characters' })
    }

    const db = getDb()
    const { data: updated, error } = await db
      .from('user_profiles')
      .update({ display_name: parsed.data.display_name.trim() })
      .eq('id', payload.sub)
      .select('id, display_name')
      .maybeSingle()

    if (error) return reply.code(500).send({ error: error.message })
    if (!updated) return reply.code(404).send({ error: 'Profile not found' })
    return { ok: true, display_name: updated.display_name }
  })

  app.patch('/api/auth/employee/profile', {
    config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const token = bearer(req)
    if (!token) return reply.code(401).send({ error: 'Unauthorized' })

    let payload: Awaited<ReturnType<typeof verifyEmpToken>>
    try {
      payload = await verifyEmpToken(token)
    } catch {
      return reply.code(401).send({ error: 'Invalid token' })
    }

    const parsed = z.object({
      name: z.string().min(1).max(120),
    }).safeParse(req.body)
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Name must be 1–120 characters' })
    }

    const db = getDb()
    const { data: emp, error: readErr } = await db
      .from('employees')
      .select('id, is_active')
      .eq('id', payload.emp_id)
      .maybeSingle()
    if (readErr) return reply.code(500).send({ error: readErr.message })
    if (!emp?.is_active) return reply.code(403).send({ error: 'Employee account is not active' })

    const { data: updated, error } = await db
      .from('employees')
      .update({ name: parsed.data.name.trim() })
      .eq('id', payload.emp_id)
      .select('id, name, emp_code')
      .maybeSingle()

    if (error) return reply.code(500).send({ error: error.message })
    if (!updated) return reply.code(404).send({ error: 'Employee not found' })
    return { ok: true, name: updated.name, emp_code: updated.emp_code }
  })
}
