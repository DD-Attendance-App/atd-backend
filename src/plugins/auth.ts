import type { FastifyReply, FastifyRequest } from 'fastify'
import fp from 'fastify-plugin'
import { env } from '../config.js'
import { getDb } from '../db/supabase.js'
import { verifyAdminToken } from '../lib/admin-jwt.js'
import { verifyEmpToken } from '../lib/emp-jwt.js'
import { effectiveAdminRole } from '../lib/effective-admin-role.js'
import { employeePortalOpen } from '../lib/employee-portal.js'
import { employeeTokenVersionMatches, loadEmployeeTokenVersion } from '../lib/employee-session.js'
import { can, permissionsFor, type Permission } from '../lib/permissions.js'
import { resolveRequestedCompanyId } from '../lib/tenant-auth.js'
import { intersectWarehouseIds } from '../lib/warehouse-scope.js'
import '../types/auth.js'

function bearer(req: FastifyRequest): string | null {
  const h = req.headers.authorization
  if (!h?.startsWith('Bearer ')) return null
  return h.slice(7).trim() || null
}

async function loadCompanyWarehouseIds(companyId: string): Promise<string[] | { error: string }> {
  const { data, error } = await getDb().from('warehouses').select('id').eq('company_id', companyId)
  if (error) {
    if (/column .*company_id/i.test(error.message) || /relation .* does not exist|Could not find the table/i.test(error.message)) {
      return []
    }
    return { error: error.message }
  }
  return (data ?? []).map(row => row.id as string).filter(Boolean)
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

      const [warehouseMemberships, companyMemberships] = await Promise.all([
        is_super_admin ? null : db.from('warehouse_members').select('warehouse_id').eq('user_id', profile.id as string),
        db.from('company_members').select('company_id, role, is_active').eq('user_id', profile.id as string).eq('is_active', true),
      ])
      let memberWarehouseIds: string[] = []
      if (warehouseMemberships) {
        const { data: memberships, error: memErr } = warehouseMemberships
        if (memErr) {
          if (/relation .* does not exist|Could not find the table/i.test(memErr.message)) {
            memberWarehouseIds = []
          } else {
            return reply.code(500).send({ error: memErr.message })
          }
        } else {
          memberWarehouseIds = (memberships ?? []).map(m => m.warehouse_id).filter(Boolean)
        }
      }

      let company_ids: string[] = []
      let company_id: string | null = null
      let company_role: string | null = null
      {
        const { data: cMem, error: cErr } = companyMemberships
        if (cErr) {
          if (!/relation .* does not exist|Could not find the table/i.test(cErr.message)) {
            return reply.code(500).send({ error: cErr.message })
          }
        } else {
          const activeMembers = cMem ?? []
          company_ids = activeMembers.map(m => m.company_id).filter(Boolean)
          if (company_ids.length) {
            const { data: cos, error: cosErr } = await db.from('companies').select('id, status').in('id', company_ids)
            if (cosErr && env.TENANT_MODE) {
              return reply.code(503).send({ error: 'Company status lookup failed', code: 'TENANT_UNAVAILABLE' })
            }
            if (!cosErr) {
              const active = new Set(
                (cos ?? [])
                  .filter(c => c.status === 'active' || c.status === 'trial')
                  .map(c => c.id as string),
              )
              company_ids = company_ids.filter(id => active.has(id))
            }
          }
          const headerRaw = req.headers['x-company-id']
          const requested = typeof headerRaw === 'string' ? headerRaw.trim() : ''
          const resolved = resolveRequestedCompanyId(requested || undefined, company_ids, is_super_admin)
          if (!resolved.ok) {
            return reply.code(403).send({ error: resolved.reason })
          }
          company_id = resolved.companyId
          if (company_id) {
            const { data: co, error: coErr } = await db.from('companies').select('id, status').eq('id', company_id).maybeSingle()
            if (coErr && env.TENANT_MODE) {
              return reply.code(503).send({ error: 'Company lookup failed', code: 'TENANT_UNAVAILABLE' })
            }
            if (!co) {
              return reply.code(403).send({ error: 'Forbidden — company selection is invalid or stale' })
            }
            if (co.status === 'suspended') {
              return reply.code(403).send({ error: 'Company suspended', code: 'COMPANY_SUSPENDED' })
            }
            if (co.status !== 'active' && co.status !== 'trial') {
              return reply.code(403).send({ error: 'Company is not active' })
            }
            company_role = activeMembers.find(m => m.company_id === company_id)?.role ?? null
            if (!is_super_admin && !company_role) {
              return reply.code(403).send({ error: 'Forbidden — not a member of this company' })
            }
          }
        }
      }

      let warehouse_ids = memberWarehouseIds
      if (company_id) {
        const companyWarehouses = await loadCompanyWarehouseIds(company_id)
        if (!Array.isArray(companyWarehouses)) {
          return reply.code(500).send({ error: companyWarehouses.error })
        }
        warehouse_ids = is_super_admin
          ? companyWarehouses
          : intersectWarehouseIds(memberWarehouseIds, companyWarehouses)
      } else if (env.TENANT_MODE && !is_super_admin) {
        warehouse_ids = []
      }

      const permissionRole = effectiveAdminRole(
        { is_super_admin, role, company_role, company_id },
        { tenantMode: env.TENANT_MODE },
      )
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
        aal: typeof payload.aal === 'string' ? payload.aal : null,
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
      if (!emp || !employeePortalOpen(emp)) {
        return reply.code(403).send({ error: 'Employee inactive or not found' })
      }
      const session = await loadEmployeeTokenVersion(String(emp.id))
      if (session.error) return reply.code(503).send({ error: 'Could not verify the employee session.' })
      if (!employeeTokenVersionMatches(payload.ver, session.version, session.present)) {
        return reply.code(401).send({ error: 'Invalid employee token' })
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
      if (env.TENANT_MODE && !req.admin.company_id) {
        return reply.code(403).send({
          error: 'No company context. Complete onboarding or send X-Company-Id for a company you belong to.',
          code: 'COMPANY_REQUIRED',
        })
      }
      const role = effectiveAdminRole(req.admin, { tenantMode: env.TENANT_MODE })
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
