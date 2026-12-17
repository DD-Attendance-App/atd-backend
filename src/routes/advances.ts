import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import { getDb } from '../db/supabase.js'
import { applyAdminCompanyEq, assertEmployeeWarehouseAccess } from '../lib/warehouse-scope.js'

export const advanceRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('preHandler', app.authenticateAdmin)

  app.get('/api/admin/advances', {
    preHandler: [app.requirePermission('salary:view')],
  }, async (req, reply) => {
    const q = req.query as { employee_id?: string; month?: string; year?: string }
    if (q.employee_id) {
      const access = await assertEmployeeWarehouseAccess(req, reply, q.employee_id)
      if (!access.ok) return
    }

    let query = getDb().from('advance_payments').select('*').order('date', { ascending: false })
    if (q.employee_id) query = query.eq('employee_id', q.employee_id)
    if (q.month) query = query.eq('deduct_month', Number(q.month))
    if (q.year) query = query.eq('deduct_year', Number(q.year))
    const { data, error } = await query
    if (error) throw error

    // When listing without employee_id, filter to allowed company + warehouses
    if (!q.employee_id && !req.admin!.is_super_admin) {
      const admin = req.admin!
      const ids = admin.warehouse_ids
      if (ids.length === 0) return reply.code(403).send({ error: 'No warehouse assigned' })
      let empQ = applyAdminCompanyEq(getDb().from('employees').select('id').in('warehouse_id', ids), admin)
      const { data: emps, error: empErr } = await empQ
      if (empErr && /column .*company_id/i.test(empErr.message)) {
        const retry = await getDb().from('employees').select('id').in('warehouse_id', ids)
        const allowed = new Set((retry.data ?? []).map((e: { id: string }) => e.id))
        return { advances: (data ?? []).filter(a => allowed.has(a.employee_id)) }
      }
      const allowed = new Set((emps ?? []).map((e: { id: string }) => e.id))
      return { advances: (data ?? []).filter(a => allowed.has(a.employee_id)) }
    }

    return { advances: data ?? [] }
  })

  app.post('/api/admin/advances', {
    preHandler: [app.requirePermission('salary:edit')],
  }, async (req, reply) => {
    const schema = z.object({
      employee_id: z.string().uuid(),
      amount: z.number().positive(),
      date: z.string().optional(),
      description: z.string().optional().nullable(),
      deduct_month: z.number().int().min(1).max(12),
      deduct_year: z.number().int().min(2000),
    })
    const parsed = schema.safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() })

    const access = await assertEmployeeWarehouseAccess(req, reply, parsed.data.employee_id)
    if (!access.ok) return

    const { data, error } = await getDb()
      .from('advance_payments')
      .insert({
        ...parsed.data,
        date: parsed.data.date ?? new Date().toISOString().slice(0, 10),
      })
      .select('*')
      .single()

    if (error) return reply.code(400).send({ error: error.message })
    return { advance: data }
  })

  app.delete('/api/admin/advances/:id', {
    preHandler: [app.requirePermission('salary:edit')],
  }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const { data: adv } = await getDb()
      .from('advance_payments')
      .select('id, employee_id')
      .eq('id', id)
      .maybeSingle()
    if (!adv) return reply.code(404).send({ error: 'Not found' })
    const access = await assertEmployeeWarehouseAccess(req, reply, adv.employee_id)
    if (!access.ok) return

    const { error } = await getDb().from('advance_payments').delete().eq('id', id)
    if (error) return reply.code(400).send({ error: error.message })
    return { ok: true }
  })
}
