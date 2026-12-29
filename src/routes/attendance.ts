import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import { getAttendanceDay, saveAttendanceDay } from '../services/attendance-register.js'
import { getDb } from '../db/supabase.js'
import { getReadCompanyFilter, getWriteCompanyId } from '../lib/tenant-context.js'
import { fetchAllPaged } from '../lib/paginate-supabase.js'
import {
  applyAdminCompanyEq,
  canAccessAllWarehouses,
  warehouseAllowedForAdmin,
} from '../lib/warehouse-scope.js'
import { adminActor, writeAuditLog } from '../services/audit-log.js'

export const attendanceRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('preHandler', app.authenticateAdmin)

  app.get('/api/admin/attendance', {
    preHandler: [app.requirePermission('attendance:view')],
  }, async (req, reply) => {
    const q = req.query as { month?: string; year?: string; warehouse_id?: string }
    const month = Number(q.month)
    const year = Number(q.year)
    if (!month || !year) return reply.code(400).send({ error: 'month and year required' })

    const admin = req.admin!
    const db = getDb()

    // Scope records to employees in allowed company + warehouses
    let empIds: string[] | null = null
    if (!canAccessAllWarehouses(admin) || q.warehouse_id || admin.company_id) {
      let empQ = applyAdminCompanyEq(db.from('employees').select('id'), admin)
      if (q.warehouse_id) {
        if (!warehouseAllowedForAdmin(admin, q.warehouse_id)) {
          return reply.code(403).send({ error: 'Forbidden — warehouse not assigned to you' })
        }
        empQ = empQ.eq('warehouse_id', q.warehouse_id)
      } else if (!canAccessAllWarehouses(admin)) {
        if (admin.warehouse_ids.length === 0) {
          return reply.code(403).send({ error: 'No warehouse assigned' })
        }
        empQ = empQ.in('warehouse_id', admin.warehouse_ids)
      }
      const { data: emps, error: empErr } = await empQ
      if (empErr) {
        if (/column .*company_id/i.test(empErr.message) && admin.company_id) {
          // Pre-migration: fall back to warehouse-only
          let fb = db.from('employees').select('id')
          if (q.warehouse_id) fb = fb.eq('warehouse_id', q.warehouse_id)
          else if (!canAccessAllWarehouses(admin)) fb = fb.in('warehouse_id', admin.warehouse_ids)
          const retry = await fb
          if (retry.error) return reply.code(500).send({ error: retry.error.message })
          if (!Array.isArray(retry.data)) return reply.code(500).send({ error: 'Employee list unavailable' })
          const ids = retry.data.map((e: { id: string }) => e.id)
          if (ids.length === 0) return { records: [], complete: true, count: 0 }
          empIds = ids
        } else {
          return reply.code(500).send({ error: empErr.message })
        }
      } else {
        if (!Array.isArray(emps)) return reply.code(500).send({ error: 'Employee list unavailable' })
        const ids = emps.map((e: { id: string }) => e.id)
        if (ids.length === 0) return { records: [], complete: true, count: 0 }
        empIds = ids
      }
    }

    const companyId = admin.company_id
    const paged = await fetchAllPaged(async (from, to) => {
      let query = db
        .from('attendance_records')
        .select('*', { count: 'exact' })
        .eq('month', month)
        .eq('year', year)
        .order('employee_id', { ascending: true })
        .order('date', { ascending: true })
        .range(from, to)
      if (companyId) query = query.eq('company_id', companyId)
      if (empIds) query = query.in('employee_id', empIds)
      const res = await query
      return { data: res.data, error: res.error, count: res.count }
    })
    if (paged.error) return reply.code(500).send({ error: paged.error })
    return { records: paged.rows, complete: true, count: paged.rows.length }
  })

  app.get('/api/admin/attendance/day', {
    preHandler: [app.requirePermission('attendance:view'), app.requirePermission('employees:view')],
  }, getAttendanceDay)

  app.post('/api/admin/attendance/bulk', {
    preHandler: [app.requirePermission('attendance:edit')],
  }, saveAttendanceDay)

  app.get('/api/admin/attendance/settings', {
    preHandler: [app.requirePermission('settings:view')],
  }, async (req, reply) => {
    const scope = await getReadCompanyFilter(req, reply)
    if (!scope.ok) return
    let query = getDb().from('attendance_settings').select('*').order('sort_order')
    if (!scope.legacy && scope.companyId) {
      query = query.eq('company_id', scope.companyId)
    }
    const { data, error } = await query
    if (error) {
      if (/column .*company_id.* does not exist/i.test(error.message) && scope.legacy !== false) {
        const fallback = await getDb().from('attendance_settings').select('*').order('sort_order')
        if (fallback.error) return reply.code(500).send({ error: fallback.error.message })
        return { settings: fallback.data ?? [] }
      }
      return reply.code(500).send({ error: error.message })
    }
    return { settings: data ?? [] }
  })

  app.post('/api/admin/attendance/settings', {
    preHandler: [app.requirePermission('settings:edit')],
  }, async (req, reply) => {
    const scope = await getWriteCompanyId(req, reply)
    if (!scope.ok) return
    const schema = z.object({
      code: z.string().min(1).max(10),
      label: z.string().min(1),
      color: z.string().optional(),
      text_color: z.string().optional(),
      calc_type: z.enum(['present', 'absent', 'half', 'ot_fixed', 'per_day_multiply', 'no_effect']),
      fixed_amount: z.number().optional(),
      multiplier: z.number().optional(),
      sort_order: z.number().optional(),
      is_active: z.boolean().optional(),
    })
    const parsed = schema.safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: 'Check the submitted values.' })

    const row: Record<string, unknown> = {
      ...parsed.data,
      code: parsed.data.code.toUpperCase(),
      fixed_amount: parsed.data.fixed_amount ?? 0,
      multiplier: parsed.data.multiplier ?? 1,
      sort_order: parsed.data.sort_order ?? 99,
    }
    if (!scope.legacy && scope.companyId) row.company_id = scope.companyId

    const { data, error } = await getDb()
      .from('attendance_settings')
      .insert(row)
      .select('*')
      .single()

    if (error) return reply.code(400).send({ error: error.message })
    if (scope.companyId) {
      const actor = adminActor(req)
      await writeAuditLog({
        companyId: scope.companyId,
        category: 'company_settings',
        action: 'attendance_type_create',
        entityType: 'attendance_settings',
        entityId: data.id as string,
        ...actor,
        newValues: { code: data.code, calc_type: data.calc_type },
      }).catch(() => undefined)
    }
    return { setting: data }
  })

  app.patch('/api/admin/attendance/settings/:id', {
    preHandler: [app.requirePermission('settings:edit')],
  }, async (req, reply) => {
    const scope = await getWriteCompanyId(req, reply)
    if (!scope.ok) return
    const { id } = req.params as { id: string }
    const schema = z.object({
      label: z.string().optional(),
      color: z.string().optional(),
      text_color: z.string().optional(),
      calc_type: z.enum(['present', 'absent', 'half', 'ot_fixed', 'per_day_multiply', 'no_effect']).optional(),
      fixed_amount: z.number().optional(),
      multiplier: z.number().optional(),
      sort_order: z.number().optional(),
      is_active: z.boolean().optional(),
    })
    const parsed = schema.safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: 'Check the submitted values.' })

    let query = getDb().from('attendance_settings').update(parsed.data).eq('id', id)
    if (!scope.legacy && scope.companyId) query = query.eq('company_id', scope.companyId)
    const { data, error } = await query.select('*').maybeSingle()

    if (error) return reply.code(400).send({ error: error.message })
    if (!data) return reply.code(404).send({ error: 'Not found' })
    if (scope.companyId) {
      const actor = adminActor(req)
      await writeAuditLog({
        companyId: scope.companyId,
        category: 'company_settings',
        action: 'attendance_type_update',
        entityType: 'attendance_settings',
        entityId: id,
        ...actor,
        newValues: parsed.data as Record<string, unknown>,
      }).catch(() => undefined)
    }
    return { setting: data }
  })

  app.delete('/api/admin/attendance/settings/:id', {
    preHandler: [app.requirePermission('settings:edit')],
  }, async (req, reply) => {
    const scope = await getWriteCompanyId(req, reply)
    if (!scope.ok) return
    const { id } = req.params as { id: string }
    const db = getDb()
    let existingQ = db.from('attendance_settings').select('is_system, company_id, code').eq('id', id)
    if (!scope.legacy && scope.companyId) existingQ = existingQ.eq('company_id', scope.companyId)
    const { data: existing } = await existingQ.maybeSingle()
    if (!existing) return reply.code(404).send({ error: 'Not found' })
    if (existing.is_system) return reply.code(400).send({ error: 'Cannot delete system type' })

    let del = db.from('attendance_settings').delete().eq('id', id)
    if (!scope.legacy && scope.companyId) del = del.eq('company_id', scope.companyId)
    const { error } = await del
    if (error) return reply.code(400).send({ error: error.message })
    if (scope.companyId) {
      const actor = adminActor(req)
      await writeAuditLog({
        companyId: scope.companyId,
        category: 'company_settings',
        action: 'attendance_type_delete',
        entityType: 'attendance_settings',
        entityId: id,
        ...actor,
        metadata: { code: existing.code },
      }).catch(() => undefined)
    }
    return { ok: true }
  })
}
