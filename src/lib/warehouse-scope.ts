import type { FastifyReply, FastifyRequest } from 'fastify'
import { getDb } from '../db/supabase.js'
import type { AdminUser } from '../types/auth.js'

/** Only super_admin may access every warehouse. Empty memberships = no access (fail closed). */
export function canAccessAllWarehouses(admin: AdminUser): boolean {
  return Boolean(admin.is_super_admin)
}

export function allowedWarehouseIds(admin: AdminUser): string[] {
  return admin.warehouse_ids
}

/**
 * Resolve warehouse filter for a list query.
 * - query warehouse_id: must be allowed
 * - scoped admin, no query: their warehouse_ids
 * - super_admin, no query: null (no filter)
 */
export function resolveWarehouseFilter(
  admin: AdminUser,
  queryWarehouseId: string | undefined,
  reply: FastifyReply,
): { ok: true; filterIds: string[] | null } | { ok: false } {
  const unrestricted = canAccessAllWarehouses(admin)

  if (queryWarehouseId) {
    if (!unrestricted && !admin.warehouse_ids.includes(queryWarehouseId)) {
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
  if (canAccessAllWarehouses(admin)) return true
  if (!warehouseId || !admin.warehouse_ids.includes(warehouseId)) {
    reply.code(403).send({ error: 'Forbidden — warehouse not assigned to you' })
    return false
  }
  return true
}

/** Load employee warehouse_id and assert access. Returns warehouse_id or null if replied with error. */
export async function assertEmployeeWarehouseAccess(
  req: FastifyRequest,
  reply: FastifyReply,
  employeeId: string,
): Promise<{ ok: true; warehouse_id: string | null } | { ok: false }> {
  const { data: emp, error } = await getDb()
    .from('employees')
    .select('id, warehouse_id')
    .eq('id', employeeId)
    .maybeSingle()
  if (error) {
    reply.code(500).send({ error: error.message })
    return { ok: false }
  }
  if (!emp) {
    reply.code(404).send({ error: 'Employee not found' })
    return { ok: false }
  }
  if (!assertWarehouseAccess(req, reply, emp.warehouse_id ?? null)) return { ok: false }
  return { ok: true, warehouse_id: emp.warehouse_id ?? null }
}

/** Load expense trip + employee warehouse and assert access. */
export async function assertTripWarehouseAccess(
  req: FastifyRequest,
  reply: FastifyReply,
  tripId: string,
): Promise<{ ok: true; trip: { id: string; status: string; employee_id: string }; warehouse_id: string | null } | { ok: false }> {
  const { data: trip, error } = await getDb()
    .from('expense_trips')
    .select('id, status, employee_id, employees(warehouse_id)')
    .eq('id', tripId)
    .maybeSingle()
  if (error) {
    reply.code(500).send({ error: error.message })
    return { ok: false }
  }
  if (!trip) {
    reply.code(404).send({ error: 'Trip not found' })
    return { ok: false }
  }
  const emp = trip.employees as { warehouse_id?: string | null } | { warehouse_id?: string | null }[] | null
  const one = Array.isArray(emp) ? emp[0] : emp
  const warehouse_id = one?.warehouse_id ?? null
  if (!assertWarehouseAccess(req, reply, warehouse_id)) return { ok: false }
  return {
    ok: true,
    trip: { id: trip.id, status: trip.status, employee_id: trip.employee_id },
    warehouse_id,
  }
}
