import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import { getDb } from '../db/supabase.js'
import { WORKING_DAYS } from '../lib/salary-calculator.js'
import { hashPin, isValidPinFormat } from '../lib/pin.js'
import { assertEmployeeWarehouseAccess, assertWarehouseAccess, resolveWarehouseFilter } from '../lib/warehouse-scope.js'

const upsertSchema = z.object({
  name: z.string().min(1),
  emp_code: z.string().min(1).max(32),
  phone: z.string().optional().nullable(),
  monthly_salary: z.number().nonnegative(),
  joining_date: z.string().min(8),
  is_active: z.boolean().optional(),
  pin: z.string().optional().nullable(),
  warehouse_id: z.string().uuid().optional().nullable(),
})

const EMP_SELECT = 'id, emp_code, name, phone, monthly_salary, per_day_rate, joining_date, is_active, login_pin, warehouse_id, warehouses(id, code, name)'

function publicEmployee(row: Record<string, unknown>) {
  const { login_pin: _, ...rest } = row
  const wh = rest.warehouses
  const warehouse = Array.isArray(wh) ? wh[0] : wh
  return {
    ...rest,
    warehouses: undefined,
    warehouse: warehouse ?? null,
    has_pin: Boolean(row.login_pin),
  }
}

export const employeeRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('preHandler', app.authenticateAdmin)

  app.get('/api/admin/employees', {
    preHandler: [app.requirePermission('employees:view')],
  }, async (req, reply) => {
    const q = req.query as { warehouse_id?: string }
    const scope = resolveWarehouseFilter(req.admin!, q.warehouse_id, reply)
    if (!scope.ok) return

    let query = getDb()
      .from('employees')
      .select(EMP_SELECT)
      .order('emp_code')
    if (scope.filterIds?.length === 1) query = query.eq('warehouse_id', scope.filterIds[0])
    else if (scope.filterIds && scope.filterIds.length > 1) query = query.in('warehouse_id', scope.filterIds)

    const { data, error } = await query
    if (error) throw error
    return { employees: (data ?? []).map(r => publicEmployee(r as Record<string, unknown>)) }
  })

  app.post('/api/admin/employees', {
    preHandler: [app.requirePermission('employees:edit')],
  }, async (req, reply) => {
    const parsed = upsertSchema.safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() })

    const body = parsed.data
    if (body.pin != null && body.pin !== '' && !isValidPinFormat(body.pin)) {
      return reply.code(400).send({ error: 'PIN must be 4–6 digits' })
    }
    if (!assertWarehouseAccess(req, reply, body.warehouse_id ?? null)) return

    const per_day_rate = Math.round((body.monthly_salary / WORKING_DAYS) * 100) / 100
    const row: Record<string, unknown> = {
      name: body.name,
      emp_code: body.emp_code.trim(),
      phone: body.phone ?? null,
      monthly_salary: body.monthly_salary,
      per_day_rate,
      joining_date: body.joining_date,
      is_active: body.is_active ?? true,
      warehouse_id: body.warehouse_id ?? null,
    }
    if (body.pin) row.login_pin = await hashPin(body.pin)

    const { data, error } = await getDb()
      .from('employees')
      .insert(row)
      .select(EMP_SELECT)
      .single()

    if (error) {
      const msg = error.message || ''
      if (body.pin && /value too long|character varying/i.test(msg)) {
        return reply.code(400).send({
          error: 'PIN column is too small for hashed PIN. Run docs/schema/compat-legacy-db.sql in Supabase (ALTER login_pin TYPE TEXT), then retry.',
        })
      }
      return reply.code(400).send({ error: msg })
    }
    return { employee: publicEmployee(data) }
  })

  app.get('/api/admin/employees/:id', {
    preHandler: [app.requirePermission('employees:view')],
  }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const access = await assertEmployeeWarehouseAccess(req, reply, id)
    if (!access.ok) return
    const { data, error } = await getDb()
      .from('employees')
      .select(EMP_SELECT)
      .eq('id', id)
      .maybeSingle()
    if (error) return reply.code(500).send({ error: error.message })
    if (!data) return reply.code(404).send({ error: 'Not found' })
    return { employee: publicEmployee(data as Record<string, unknown>) }
  })

  app.patch('/api/admin/employees/:id', {
    preHandler: [app.requirePermission('employees:edit')],
  }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const access = await assertEmployeeWarehouseAccess(req, reply, id)
    if (!access.ok) return
    const parsed = upsertSchema.partial().safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() })

    const body = parsed.data
    if (body.pin != null && body.pin !== '' && !isValidPinFormat(body.pin)) {
      return reply.code(400).send({ error: 'PIN must be 4–6 digits' })
    }
    if (body.warehouse_id !== undefined) {
      if (!assertWarehouseAccess(req, reply, body.warehouse_id ?? null)) return
    }

    const patch: Record<string, unknown> = { updated_at: new Date().toISOString() }
    if (body.name != null) patch.name = body.name
    if (body.emp_code != null) patch.emp_code = body.emp_code.trim()
    if (body.phone !== undefined) patch.phone = body.phone
    if (body.joining_date != null) patch.joining_date = body.joining_date
    if (body.is_active != null) patch.is_active = body.is_active
    if (body.warehouse_id !== undefined) patch.warehouse_id = body.warehouse_id
    if (body.monthly_salary != null) {
      patch.monthly_salary = body.monthly_salary
      patch.per_day_rate = Math.round((body.monthly_salary / WORKING_DAYS) * 100) / 100
    }
    if (body.pin) patch.login_pin = await hashPin(body.pin)

    const { data, error } = await getDb()
      .from('employees')
      .update(patch)
      .eq('id', id)
      .select(EMP_SELECT)
      .maybeSingle()

    if (error) {
      const msg = error.message || ''
      if (body.pin && /value too long|character varying/i.test(msg)) {
        return reply.code(400).send({
          error: 'PIN column is too small for hashed PIN. Run docs/schema/compat-legacy-db.sql in Supabase (ALTER login_pin TYPE TEXT), then retry.',
        })
      }
      return reply.code(400).send({ error: msg })
    }
    if (!data) return reply.code(404).send({ error: 'Not found' })
    return { employee: publicEmployee(data as Record<string, unknown>) }
  })

  app.put('/api/admin/employees/:id/overrides', {
    preHandler: [app.requirePermission('employees:edit')],
  }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const access = await assertEmployeeWarehouseAccess(req, reply, id)
    if (!access.ok) return
    const schema = z.object({
      overrides: z.array(z.object({
        type_code: z.string(),
        override_amount: z.number().nullable().optional(),
        override_multiplier: z.number().nullable().optional(),
      })),
    })
    const parsed = schema.safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() })

    const db = getDb()
    await db.from('employee_type_overrides').delete().eq('employee_id', id)
    if (parsed.data.overrides.length) {
      const rows = parsed.data.overrides.map(o => ({
        employee_id: id,
        type_code: o.type_code,
        override_amount: o.override_amount ?? null,
        override_multiplier: o.override_multiplier ?? null,
      }))
      const { error } = await db.from('employee_type_overrides').insert(rows)
      if (error) return reply.code(400).send({ error: error.message })
    }
    const { data } = await db.from('employee_type_overrides').select('*').eq('employee_id', id)
    return { overrides: data ?? [] }
  })
}
