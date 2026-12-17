import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import { getDb } from '../db/supabase.js'
import { getReadCompanyFilter, getWriteCompanyId } from '../lib/tenant-context.js'
import {
  applyAdminCompanyEq,
  assertWarehouseAccess,
  canAccessAllWarehouses,
} from '../lib/warehouse-scope.js'

const bulkSchema = z.object({
  date: z.string().min(8),
  marks: z.array(z.object({
    employee_id: z.string().uuid(),
    status: z.string().min(1).max(10),
  })),
})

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
        if (!canAccessAllWarehouses(admin) && !admin.warehouse_ids.includes(q.warehouse_id)) {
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
          const ids = (retry.data ?? []).map((e: { id: string }) => e.id)
          if (ids.length === 0) return { records: [] }
          empIds = ids
        } else {
          return reply.code(500).send({ error: empErr.message })
        }
      } else {
        const ids = (emps ?? []).map((e: { id: string }) => e.id)
        if (ids.length === 0) return { records: [] }
        empIds = ids
      }
    }

    let query = db
      .from('attendance_records')
      .select('*')
      .eq('month', month)
      .eq('year', year)
    if (empIds) query = query.in('employee_id', empIds)

    const { data, error } = await query
    if (error) return reply.code(500).send({ error: error.message })
    return { records: data ?? [] }
  })

  app.post('/api/admin/attendance/bulk', {
    preHandler: [app.requirePermission('attendance:edit')],
  }, async (req, reply) => {
    const parsed = bulkSchema.safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() })

    const { date, marks } = parsed.data
    if (marks.length === 0) return { saved: 0, records: [] }

    // Verify every employee is in an allowed warehouse
    const ids = [...new Set(marks.map(m => m.employee_id))]
    let empQ = getDb().from('employees').select('id, warehouse_id, company_id').in('id', ids)
    empQ = applyAdminCompanyEq(empQ, req.admin!)
    let { data: emps, error: empErr } = await empQ
    if (empErr && /column .*company_id/i.test(empErr.message)) {
      const retry = await getDb().from('employees').select('id, warehouse_id').in('id', ids)
      emps = retry.data as typeof emps
      empErr = retry.error
    }
    if (empErr) return reply.code(500).send({ error: empErr.message })
    if ((emps ?? []).length !== ids.length) {
      return reply.code(400).send({ error: 'One or more employees not found or outside your company' })
    }
    for (const emp of emps ?? []) {
      if (!assertWarehouseAccess(req, reply, emp.warehouse_id ?? null)) return
    }

    const d = new Date(date + 'T00:00:00')
    const month = d.getMonth() + 1
    const year = d.getFullYear()

    const rows = marks.map(m => ({
      employee_id: m.employee_id,
      date,
      month,
      year,
      status: m.status,
      updated_at: new Date().toISOString(),
    }))

    const { data, error } = await getDb()
      .from('attendance_records')
      .upsert(rows, { onConflict: 'employee_id,date' })
      .select('*')

    if (error) return reply.code(400).send({ error: error.message })
    return { saved: data?.length ?? 0, records: data ?? [] }
  })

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
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() })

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
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() })

    let query = getDb().from('attendance_settings').update(parsed.data).eq('id', id)
    if (!scope.legacy && scope.companyId) query = query.eq('company_id', scope.companyId)
    const { data, error } = await query.select('*').maybeSingle()

    if (error) return reply.code(400).send({ error: error.message })
    if (!data) return reply.code(404).send({ error: 'Not found' })
    return { setting: data }
  })

  app.delete('/api/admin/attendance/settings/:id', {
    preHandler: [app.requirePermission('settings:edit')],
  }, async (req, reply) => {
    const scope = await getWriteCompanyId(req, reply)
    if (!scope.ok) return
    const { id } = req.params as { id: string }
    const db = getDb()
    let existingQ = db.from('attendance_settings').select('is_system, company_id').eq('id', id)
    if (!scope.legacy && scope.companyId) existingQ = existingQ.eq('company_id', scope.companyId)
    const { data: existing } = await existingQ.maybeSingle()
    if (!existing) return reply.code(404).send({ error: 'Not found' })
    if (existing.is_system) return reply.code(400).send({ error: 'Cannot delete system type' })

    let del = db.from('attendance_settings').delete().eq('id', id)
    if (!scope.legacy && scope.companyId) del = del.eq('company_id', scope.companyId)
    const { error } = await del
    if (error) return reply.code(400).send({ error: error.message })
    return { ok: true }
  })
}
