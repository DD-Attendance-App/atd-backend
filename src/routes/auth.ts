import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import { getDb } from '../db/supabase.js'
import { verifyAdminToken } from '../lib/admin-jwt.js'
import { signEmpToken, verifyEmpToken } from '../lib/emp-jwt.js'
import { permissionsFor } from '../lib/permissions.js'
import { hashPin, isPinHashed, isValidPinFormat, verifyPin } from '../lib/pin.js'

const loginSchema = z.object({
  emp_code: z.string().min(1).max(32),
  pin: z.string().min(4).max(6),
})

function bearer(req: { headers: { authorization?: string } }): string | null {
  const h = req.headers.authorization
  if (!h?.startsWith('Bearer ')) return null
  return h.slice(7).trim() || null
}

export const authRoutes: FastifyPluginAsync = async (app) => {
  app.post('/api/auth/employee/login', {
    config: {
      rateLimit: { max: 20, timeWindow: '1 minute' },
    },
  }, async (req, reply) => {
    const parsed = loginSchema.safeParse(req.body)
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Invalid emp_code or pin' })
    }
    const { emp_code, pin } = parsed.data
    if (!isValidPinFormat(pin)) {
      return reply.code(400).send({ error: 'PIN must be 4–6 digits' })
    }

    const db = getDb()
    const { data: emp, error } = await db
      .from('employees')
      .select('id, emp_code, name, login_pin, is_active, monthly_salary, per_day_rate')
      .eq('emp_code', emp_code.trim())
      .maybeSingle()

    if (error) return reply.code(500).send({ error: error.message })
    if (!emp || !emp.is_active || !emp.login_pin) {
      return reply.code(401).send({ error: 'Invalid credentials' })
    }

    const ok = await verifyPin(pin, emp.login_pin)
    if (!ok) return reply.code(401).send({ error: 'Invalid credentials' })

    // Upgrade legacy plaintext PIN → bcrypt hash when column allows TEXT
    if (emp.login_pin && !isPinHashed(emp.login_pin)) {
      try {
        const hashed = await hashPin(pin)
        await db.from('employees').update({ login_pin: hashed }).eq('id', emp.id)
      } catch {
        /* ignore if column still too short — run compat SQL */
      }
    }

    const token = await signEmpToken({ emp_id: emp.id, emp_code: emp.emp_code })
    return {
      token,
      employee: {
        id: emp.id,
        emp_code: emp.emp_code,
        name: emp.name,
        monthly_salary: emp.monthly_salary,
        per_day_rate: emp.per_day_rate,
      },
    }
  })

  app.get('/api/auth/me', async (req, reply) => {
    const token = bearer(req)
    if (!token) return reply.code(401).send({ error: 'Unauthorized' })

    // Employee JWT (HS256)
    try {
      const payload = await verifyEmpToken(token)
      const { data: emp, error } = await getDb()
        .from('employees')
        .select('id, emp_code, name, is_active')
        .eq('id', payload.emp_id)
        .maybeSingle()
      if (!error && emp?.is_active) {
        return {
          type: 'employee' as const,
          user: {
            id: emp.id,
            emp_code: emp.emp_code,
            name: emp.name,
            role: 'employee' as const,
          },
        }
      }
    } catch {
      /* try admin */
    }

    try {
      const payload = await verifyAdminToken(token)
      const { data: profile, error } = await getDb()
        .from('user_profiles')
        .select('id, role')
        .eq('id', payload.sub)
        .maybeSingle()

      if (error) return reply.code(500).send({ error: error.message })
      if (!profile) {
        return reply.code(403).send({ error: 'Admin profile missing — create user_profiles row' })
      }

      const role = profile.role === 'super_admin' ? 'super_admin'
        : (profile.role || 'admin')
      if (role === 'employee') {
        return reply.code(403).send({ error: 'Forbidden — admin access required' })
      }
      return {
        type: 'admin' as const,
        user: {
          id: profile.id,
          email: payload.email,
          role,
          display_name: null,
          is_super_admin: role === 'super_admin',
          permissions: permissionsFor(role),
        },
      }
    } catch {
      return reply.code(401).send({ error: 'Invalid token' })
    }
  })

  /** Create `user_profiles` for self-serve sign-up (email, Google, phone). Idempotent. */
  app.post('/api/auth/bootstrap-profile', {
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

    const db = getDb()
    const { data: existing } = await db
      .from('user_profiles')
      .select('id')
      .eq('id', payload.sub)
      .maybeSingle()

    if (existing) return { ok: true, created: false }

    const { data: authData, error: authErr } = await db.auth.getUser(token)
    if (authErr || !authData.user) {
      return reply.code(401).send({ error: 'Could not load auth user' })
    }

    const u = authData.user
    const meta = u.user_metadata ?? {}
    const displayName = (meta.display_name ?? meta.full_name ?? meta.name ?? null) as string | null
    const email = u.email ?? payload.email ?? null
    const phone = u.phone ?? null

    const profileRow: Record<string, unknown> = {
      id: payload.sub,
      role: 'admin',
      email,
      display_name: displayName ?? (phone ? `+${phone.replace(/^\+/, '')}` : null),
      is_active: true,
      is_super_admin: false,
    }

    let { error: profileErr } = await db.from('user_profiles').insert(profileRow)
    if (profileErr && /column .* does not exist/i.test(profileErr.message)) {
      const retry = await db.from('user_profiles').insert({ id: payload.sub, role: 'admin' })
      profileErr = retry.error
    }

    if (profileErr) {
      return reply.code(500).send({ error: profileErr.message })
    }

    return { ok: true, created: true }
  })
}
