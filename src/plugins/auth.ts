import type { FastifyReply, FastifyRequest } from 'fastify'
import fp from 'fastify-plugin'
import { getDb } from '../db/supabase.js'
import { verifyAdminToken } from '../lib/admin-jwt.js'
import { verifyEmpToken } from '../lib/emp-jwt.js'
import { effectiveAdminRole } from '../lib/effective-admin-role.js'
import { can, permissionsFor, type Permission } from '../lib/permissions.js'
import '../types/auth.js'

function bearer(req: FastifyRequest): string | null {
  const h = req.headers.authorization
  if (!h?.startsWith('Bearer ')) return null
  return h.slice(7).trim() || null
}

export const authPlugin = fp(async (app) => {
  app.decorate('authenticateAdmin', async (req: FastifyRequest, reply: FastifyReply) => {
    const token = bearer(req)
    if (!token) return reply.code(401).send({ error: 'Unauthorized' })

    try {
      const payload = await verifyAdminToken(token)
      const db = getDb()

      let profile: Record<string, unknown> | null = null
      {
        const res = await db
          .from('user_profiles')
          .select('id, role, is_active, is_super_admin, display_name, email')
          .eq('id', payload.sub)
          .maybeSingle()
        if (res.error && /column .* does not exist/i.test(res.error.message)) {
          const fallback = await db
            .from('user_profiles')
            .select('id, role')
            .eq('id', payload.sub)
            .maybeSingle()
          if (fallback.error) return reply.code(500).send({ error: fallback.error.message })
          profile = fallback.data
        } else if (res.error) {
          return reply.code(500).send({ error: res.error.message })
        } else {
          profile = res.data
        }
      }

      if (!profile) {
        return reply.code(403).send({ error: 'Admin profile missing — create user_profiles row' })
      }

      if (profile.is_active === false) {
        return reply.code(403).send({ error: 'Account deactivated' })
      }

      const roleRaw = String(profile.role || 'admin')
      const is_super_admin = Boolean(profile.is_super_admin) || roleRaw === 'super_admin'
      const role = is_super_admin ? 'super_admin' : roleRaw
      if (role === 'employee') {
        return reply.code(403).send({ error: 'Forbidden — admin access required' })
      }

      let warehouse_ids: string[] = []
      if (!is_super_admin) {
        const { data: memberships, error: memErr } = await db
          .from('warehouse_members')
          .select('warehouse_id')
          .eq('user_id', profile.id as string)
        if (memErr) {
          // Fail closed — never grant unrestricted access on membership lookup failure
          if (/relation .* does not exist|Could not find the table/i.test(memErr.message)) {
            warehouse_ids = []
          } else {
            return reply.code(500).send({ error: memErr.message })
          }
        } else {
          warehouse_ids = (memberships ?? []).map(m => m.warehouse_id).filter(Boolean)
        }
      }

      let company_ids: string[] = []
      let company_id: string | null = null
      let company_role: string | null = null
      {
        const { data: cMem, error: cErr } = await db
          .from('company_members')
          .select('company_id, role, is_active')
          .eq('user_id', profile.id as string)
          .eq('is_active', true)
        if (cErr) {
          if (!/relation .* does not exist|Could not find the table/i.test(cErr.message)) {
            return reply.code(500).send({ error: cErr.message })
          }
          // Table missing → pre-tenant; leave empty (TENANT_MODE enforced in company-scope)
        } else {
          company_ids = (cMem ?? []).map(m => m.company_id).filter(Boolean)
          const headerRaw = req.headers['x-company-id']
          const requested = typeof headerRaw === 'string' ? headerRaw.trim() : ''
          if (is_super_admin && requested) {
            company_id = requested
          } else if (requested && company_ids.includes(requested)) {
            company_id = requested
            company_role = (cMem ?? []).find(m => m.company_id === requested)?.role ?? null
          } else if (company_ids.length === 1) {
            company_id = company_ids[0]
            company_role = (cMem ?? [])[0]?.role ?? null
          } else if (company_ids.length > 1 && !requested) {
            company_id = company_ids[0]
            company_role = (cMem ?? []).find(m => m.company_id === company_id)?.role ?? null
          }
        }
      }

      const permissionRole = effectiveAdminRole({ is_super_admin, role, company_role })
      req.admin = {
        id: profile.id as string,
        email: (payload.email as string | undefined) ?? (profile.email as string | undefined),
        role,
        display_name: (profile.display_name as string | null) ?? null,
        is_super_admin,
        permissions: permissionsFor(permissionRole),
        warehouse_ids,
        company_ids,
        company_id,
        company_role,
      }
    } catch {
      return reply.code(401).send({ error: 'Invalid admin token' })
    }
  })

  app.decorate('authenticateEmployee', async (req: FastifyRequest, reply: FastifyReply) => {
    const token = bearer(req)
    if (!token) return reply.code(401).send({ error: 'Unauthorized' })

    try {
      const payload = await verifyEmpToken(token)
      const db = getDb()
      const { data: emp, error } = await db
        .from('employees')
        .select('id, emp_code, name, is_active, company_id, warehouse_id, exit_date, last_working_day')
        .eq('id', payload.emp_id)
        .maybeSingle()

      if (error) return reply.code(500).send({ error: error.message })
      const today = new Date().toISOString().slice(0, 10)
      const lwd = (emp?.last_working_day as string | null) ?? (emp?.exit_date as string | null)
      const portalOpen = emp?.is_active || (lwd != null && today <= lwd)
      if (!emp || !portalOpen) {
        return reply.code(403).send({ error: 'Employee inactive or not found' })
      }

      req.employee = {
        id: emp.id,
        emp_code: emp.emp_code,
        name: emp.name,
        role: 'employee',
        company_id: (emp as { company_id?: string | null }).company_id ?? null,
        warehouse_id: (emp as { warehouse_id?: string | null }).warehouse_id ?? null,
      }
    } catch {
      return reply.code(401).send({ error: 'Invalid employee token' })
    }
  })

  app.decorate('requirePermission', (permission: Permission) => {
    return async (req: FastifyRequest, reply: FastifyReply) => {
      if (!req.admin) return reply.code(401).send({ error: 'Unauthorized' })
      const role = effectiveAdminRole(req.admin)
      if (!can(role, permission)) {
        return reply.code(403).send({ error: 'Forbidden' })
      }
    }
  })
})

declare module 'fastify' {
  interface FastifyInstance {
    authenticateAdmin: (req: FastifyRequest, reply: FastifyReply) => Promise<void>
    authenticateEmployee: (req: FastifyRequest, reply: FastifyReply) => Promise<void>
    requirePermission: (
      permission: Permission,
    ) => (req: FastifyRequest, reply: FastifyReply) => Promise<void>
  }
}
