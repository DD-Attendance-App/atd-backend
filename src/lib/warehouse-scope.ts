import type { FastifyReply, FastifyRequest } from 'fastify'
import { getDb } from '../db/supabase.js'
import type { AdminUser } from '../types/auth.js'

/**
 * Platform admins may access every warehouse in the selected company.
 * Company membership is still required for non-platform users.
 */
export function canAccessAllWarehouses(admin: AdminUser): boolean {
  return Boolean(admin.is_super_admin)
}

export function intersectWarehouseIds(memberIds: string[], companyWarehouseIds: string[]): string[] {
  const allowed = new Set(companyWarehouseIds)
  return memberIds.filter(id => allowed.has(id))
}

export function allowedWarehouseIds(admin: AdminUser): string[] {
  return admin.warehouse_ids
}

/** When a company is selected, warehouse IDs must belong to that company. */
export function warehouseAllowedForAdmin(admin: AdminUser, warehouseId: string | null | undefined): boolean {
  if (!warehouseId) return false
  if (admin.company_id) {
    return admin.warehouse_ids.includes(warehouseId)
  }
  if (canAccessAllWarehouses(admin)) return true
  return admin.warehouse_ids.includes(warehouseId)
}

/**
 * Resolve warehouse filter for a list query.
 * - query warehouse_id: must be allowed in the selected company
 * - scoped admin, no query: their warehouse_ids
 * - super_admin, no query: null (no warehouse filter; company_id still applied)
 */
export function resolveWarehouseFilter(
  admin: AdminUser,
  queryWarehouseId: string | undefined,
  reply: FastifyReply,
): { ok: true; filterIds: string[] | null } | { ok: false } {
  const unrestricted = canAccessAllWarehouses(admin)

  if (queryWarehouseId) {
    if (!warehouseAllowedForAdmin(admin, queryWarehouseId)) {
      reply.code(403).send({ error: 'Forbidden — warehouse not assigned to you' })
      return { ok: false }
    }
    return { ok: true, filterIds: [queryWarehouseId] }
  }

  if (unrestricted) return { ok: true, filterIds: null }
  if (admin.warehouse_ids.length === 0) {
    reply.code(403).send({ error: 'No warehouse assigned' })
    return { ok: false }
  }
  return { ok: true, filterIds: admin.warehouse_ids }
}

export function assertWarehouseAccess(
  req: FastifyRequest,
  reply: FastifyReply,
  warehouseId: string | null | undefined,
): boolean {
  const admin = req.admin
  if (!admin) {
    reply.code(401).send({ error: 'Unauthorized' })
    return false
  }
  if (!warehouseAllowedForAdmin(admin, warehouseId)) {
    reply.code(403).send({ error: 'Forbidden — warehouse not assigned to you' })
    return false
  }
  return true
}

/** Apply company_id filter whenever a company is selected, including platform support. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- Supabase builders blow TS recursion limits
export function applyAdminCompanyEq(query: any, admin: AdminUser, column = 'company_id') {
  if (admin.company_id) {
    return query.eq(column, admin.company_id)
  }
  return query
}

/** Load employee warehouse_id (+ company) and assert access. */
export async function assertEmployeeWarehouseAccess(
  req: FastifyRequest,
  reply: FastifyReply,
  employeeId: string,
): Promise<{ ok: true; warehouse_id: string | null; company_id: string | null } | { ok: false }> {
  const { data: emp, error } = await getDb()
    .from('employees')
    .select('id, warehouse_id, company_id')
    .eq('id', employeeId)
    .maybeSingle()
  if (error) {
    // Pre-migration DBs may lack company_id
    if (/column .*company_id/i.test(error.message)) {
      const fallback = await getDb()
        .from('employees')
        .select('id, warehouse_id')
        .eq('id', employeeId)
        .maybeSingle()
      if (fallback.error) {
        reply.code(500).send({ error: fallback.error.message })
        return { ok: false }
      }
      if (!fallback.data) {
        reply.code(404).send({ error: 'Employee not found' })
        return { ok: false }
      }
      if (!assertWarehouseAccess(req, reply, fallback.data.warehouse_id ?? null)) return { ok: false }
      return { ok: true, warehouse_id: fallback.data.warehouse_id ?? null, company_id: null }
    }
    reply.code(500).send({ error: error.message })
    return { ok: false }
  }
  if (!emp) {
    reply.code(404).send({ error: 'Employee not found' })
    return { ok: false }
  }
  const admin = req.admin!
  if (emp.company_id && admin.company_id && emp.company_id !== admin.company_id) {
    reply.code(403).send({ error: 'Forbidden — employee belongs to another company' })
    return { ok: false }
  }
  if (!assertWarehouseAccess(req, reply, emp.warehouse_id ?? null)) return { ok: false }
  return {
    ok: true,
    warehouse_id: emp.warehouse_id ?? null,
    company_id: (emp.company_id as string | null) ?? null,
  }
}

/** Load expense trip + employee warehouse/company and assert access. */
export async function assertTripWarehouseAccess(
  req: FastifyRequest,
  reply: FastifyReply,
  tripId: string,
): Promise<{
  ok: true
  trip: { id: string; status: string; employee_id: string }
  warehouse_id: string | null
  company_id: string | null
} | { ok: false }> {
  let { data: trip, error } = await getDb()
    .from('expense_trips')
    .select('id, status, employee_id, company_id, employees(warehouse_id, company_id)')
    .eq('id', tripId)
    .maybeSingle()
  if (error && /column .*company_id/i.test(error.message)) {
    const retry = await getDb()
      .from('expense_trips')
      .select('id, status, employee_id, employees(warehouse_id)')
      .eq('id', tripId)
      .maybeSingle()
    trip = retry.data as typeof trip
    error = retry.error
  }
  if (error) {
    reply.code(500).send({ error: error.message })
    return { ok: false }
  }
  if (!trip) {
    reply.code(404).send({ error: 'Trip not found' })
    return { ok: false }
  }
  const emp = trip.employees as
    | { warehouse_id?: string | null; company_id?: string | null }
    | { warehouse_id?: string | null; company_id?: string | null }[]
    | null
  const one = Array.isArray(emp) ? emp[0] : emp
  const warehouse_id = one?.warehouse_id ?? null
  const company_id =
    (trip as { company_id?: string | null }).company_id
    ?? one?.company_id
    ?? null
  const admin = req.admin!
  if (company_id && admin.company_id && company_id !== admin.company_id) {
    reply.code(403).send({ error: 'Forbidden — trip belongs to another company' })
    return { ok: false }
  }
  if (!assertWarehouseAccess(req, reply, warehouse_id)) return { ok: false }
  return {
    ok: true,
    trip: { id: trip.id, status: trip.status, employee_id: trip.employee_id },
    warehouse_id,
    company_id,
  }
}
