import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import { getDb } from '../db/supabase.js'
import { getReadCompanyFilter, getWriteCompanyId } from '../lib/tenant-context.js'
import { assertEmployeeWarehouseAccess } from '../lib/warehouse-scope.js'
import {
  computeRuleForEmployees,
  countLeaveDays,
  leaveWindowsForYear,
  type LeaveBonusRule,
} from '../services/leave-bonus.js'

const bankSchema = z.object({
  account_name: z.string().optional().nullable(),
  bank_name: z.string().optional().nullable(),
  account_number: z.string().optional().nullable(),
  ifsc: z.string().optional().nullable(),
  upi_id: z.string().optional().nullable(),
  notes: z.string().optional().nullable(),
})

const ruleSchema = z.object({
  code: z.string().min(1).max(40),
  label: z.string().min(1),
  period_type: z.enum(['quarterly', 'half_yearly', 'yearly', 'custom']),
  period_start: z.string().min(8),
  period_end: z.string().min(8),
  max_leave_days: z.number().nonnegative(),
  bonus_amount: z.number().nonnegative(),
  count_statuses: z.array(z.string()).optional(),
  is_active: z.boolean().optional(),
})

export const employeeHistoryRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('preHandler', app.authenticateAdmin)

  // ── Track record / history ───────────────────────────────
  app.get('/api/admin/employees/:id/history', {
    preHandler: [app.requirePermission('employees:view')],
  }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const access = await assertEmployeeWarehouseAccess(req, reply, id)
    if (!access.ok) return
    const q = req.query as { year?: string }
    const year = Number(q.year) || new Date().getFullYear()
    const db = getDb()

    const { data: employee, error: e1 } = await db
      .from('employees')
      .select('id, emp_code, name, phone, monthly_salary, per_day_rate, joining_date, is_active, warehouse_id, warehouses(id, code, name)')
      .eq('id', id)
      .maybeSingle()
    if (e1) return reply.code(500).send({ error: e1.message })
    if (!employee) return reply.code(404).send({ error: 'Employee not found' })

    const windows = leaveWindowsForYear(year)
    const yearFrom = windows.find(w => w.key === 'year')!.from
    const yearTo = windows.find(w => w.key === 'year')!.to

    const [
      { data: bank },
      { data: yearAtt },
      { data: advances },
      { data: salaries },
      { data: requests },
      { data: bonuses },
      { data: rules },
    ] = await Promise.all([
      db.from('employee_bank_details').select('*').eq('employee_id', id).maybeSingle(),
      db.from('attendance_records').select('date, status').eq('employee_id', id)
        .gte('date', yearFrom).lte('date', yearTo),
      db.from('advance_payments').select('*').eq('employee_id', id).order('date', { ascending: false }).limit(20),
      db.from('monthly_salary').select('month, year, present_days, absent_days, payable_amount, paid_amount, balance_amount, is_finalized')
        .eq('employee_id', id).eq('year', year).order('month'),
      db.from('attendance_requests').select('id, request_type, date_from, date_to, reason, status, created_at')
        .eq('employee_id', id).order('created_at', { ascending: false }).limit(30),
      db.from('employee_period_bonuses').select('*, leave_bonus_rules(code, label, period_start, period_end, max_leave_days, bonus_amount)')
        .eq('employee_id', id).order('created_at', { ascending: false }),
      db.from('leave_bonus_rules').select('*').eq('is_active', true).order('period_start', { ascending: false }),
    ])

    const leavePeriods = []
    for (const w of windows) {
      const days = await countLeaveDays({ employeeId: id, from: w.from, to: w.to, statuses: ['L'] })
      leavePeriods.push({ ...w, leaveDays: days })
    }

    const statusCounts: Record<string, number> = {}
    for (const r of yearAtt ?? []) {
      statusCounts[r.status] = (statusCounts[r.status] ?? 0) + 1
    }

    const empRow = employee as Record<string, unknown>
    const whRaw = empRow.warehouses
    const warehouse = Array.isArray(whRaw) ? whRaw[0] : whRaw
    const { warehouses: _w, ...empRest } = empRow

    return {
      year,
      employee: {
        ...empRest,
        warehouse: warehouse ?? null,
      },
      bank: bank ?? null,
      joining: {
        joining_date: employee.joining_date,
        tenureDays: employee.joining_date
          ? Math.max(0, Math.floor((Date.now() - new Date(employee.joining_date).getTime()) / 86400000))
          : null,
      },
      leavePeriods,
      statusCounts,
      advances: advances ?? [],
      salaries: salaries ?? [],
      requests: requests ?? [],
      periodBonuses: bonuses ?? [],
      activeRules: rules ?? [],
    }
  })

  // ── Bank details ─────────────────────────────────────────
  app.get('/api/admin/employees/:id/bank', {
    preHandler: [app.requirePermission('employees:view')],
  }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const access = await assertEmployeeWarehouseAccess(req, reply, id)
    if (!access.ok) return
    const { data, error } = await getDb()
      .from('employee_bank_details')
      .select('*')
      .eq('employee_id', id)
      .maybeSingle()
    if (error) return reply.code(500).send({ error: error.message })
    return { bank: data ?? null }
  })

  app.put('/api/admin/employees/:id/bank', {
    preHandler: [app.requirePermission('employees:edit')],
  }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const access = await assertEmployeeWarehouseAccess(req, reply, id)
    if (!access.ok) return
    const parsed = bankSchema.safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() })

    const { data, error } = await getDb()
      .from('employee_bank_details')
      .upsert({
        employee_id: id,
        ...parsed.data,
        updated_at: new Date().toISOString(),
      })
      .select('*')
      .single()
    if (error) return reply.code(400).send({ error: error.message })
    return { bank: data }
  })

  // ── Leave bonus rules (tenant-scoped when company_id present) ──
  app.get('/api/admin/leave-bonus-rules', {
    preHandler: [app.requirePermission('settings:view')],
  }, async (req, reply) => {
    const scope = await getReadCompanyFilter(req, reply)
    if (!scope.ok) return
    let query = getDb().from('leave_bonus_rules').select('*').order('period_start', { ascending: false })
    if (!scope.legacy && scope.companyId) query = query.eq('company_id', scope.companyId)
    const { data, error } = await query
    if (error) {
      if (/column .*company_id/i.test(error.message)) {
        const fb = await getDb().from('leave_bonus_rules').select('*').order('period_start', { ascending: false })
        if (fb.error) return reply.code(500).send({ error: fb.error.message })
        return { rules: fb.data ?? [] }
      }
      return reply.code(500).send({ error: error.message })
    }
    return { rules: data ?? [] }
  })

  app.post('/api/admin/leave-bonus-rules', {
    preHandler: [app.requirePermission('settings:edit')],
  }, async (req, reply) => {
    const scope = await getWriteCompanyId(req, reply)
    if (!scope.ok) return
    const parsed = ruleSchema.safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() })
    const body = parsed.data
    const row: Record<string, unknown> = {
      ...body,
      code: body.code.trim().toUpperCase(),
      count_statuses: body.count_statuses?.length ? body.count_statuses : ['L'],
      is_active: body.is_active ?? true,
    }
    if (!scope.legacy && scope.companyId) row.company_id = scope.companyId
    const { data, error } = await getDb().from('leave_bonus_rules').insert(row).select('*').single()
    if (error) return reply.code(400).send({ error: error.message })
    return { rule: data }
  })

  app.patch('/api/admin/leave-bonus-rules/:id', {
    preHandler: [app.requirePermission('settings:edit')],
  }, async (req, reply) => {
    const scope = await getWriteCompanyId(req, reply)
    if (!scope.ok) return
    const { id } = req.params as { id: string }
    const parsed = ruleSchema.partial().safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() })
    const patch = { ...parsed.data }
    if (patch.code) patch.code = patch.code.trim().toUpperCase()
    let query = getDb().from('leave_bonus_rules').update(patch).eq('id', id)
    if (!scope.legacy && scope.companyId) query = query.eq('company_id', scope.companyId)
    const { data, error } = await query.select('*').single()
    if (error) return reply.code(400).send({ error: error.message })
    return { rule: data }
  })

  app.delete('/api/admin/leave-bonus-rules/:id', {
    preHandler: [app.requirePermission('settings:edit')],
  }, async (req, reply) => {
    const scope = await getWriteCompanyId(req, reply)
    if (!scope.ok) return
    const { id } = req.params as { id: string }
    let del = getDb().from('leave_bonus_rules').delete().eq('id', id)
    if (!scope.legacy && scope.companyId) del = del.eq('company_id', scope.companyId)
    const { error } = await del
    if (error) return reply.code(400).send({ error: error.message })
    return { ok: true }
  })

  app.post('/api/admin/leave-bonus-rules/:id/compute', {
    preHandler: [app.requirePermission('salary:edit')],
  }, async (req, reply) => {
    const scope = await getWriteCompanyId(req, reply)
    if (!scope.ok) return
    const { id } = req.params as { id: string }
    const body = (req.body ?? {}) as { employee_ids?: string[] }
    let ruleQ = getDb().from('leave_bonus_rules').select('*').eq('id', id)
    if (!scope.legacy && scope.companyId) ruleQ = ruleQ.eq('company_id', scope.companyId)
    const { data: rule, error } = await ruleQ.maybeSingle()
    if (error) return reply.code(500).send({ error: error.message })
    if (!rule) return reply.code(404).send({ error: 'Rule not found' })

    try {
      // Prefer explicit employee_ids; never compute across all tenants without filter
      const ids = body.employee_ids
      if (!ids?.length && !scope.legacy && scope.companyId) {
        const { data: emps } = await getDb()
          .from('employees')
          .select('id')
          .eq('company_id', scope.companyId)
          .eq('is_active', true)
        const results = await computeRuleForEmployees(
          rule as LeaveBonusRule,
          (emps ?? []).map(e => e.id),
        )
        return { results, count: results.length }
      }
      const results = await computeRuleForEmployees(rule as LeaveBonusRule, ids)
      return { results, count: results.length }
    } catch (err) {
      return reply.code(500).send({ error: err instanceof Error ? err.message : 'Compute failed' })
    }
  })

  app.get('/api/admin/leave-bonus-rules/:id/results', {
    preHandler: [app.requirePermission('salary:view')],
  }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const { data, error } = await getDb()
      .from('employee_period_bonuses')
      .select('*, employees(id, emp_code, name)')
      .eq('rule_id', id)
      .order('leave_days', { ascending: true })
    if (error) return reply.code(500).send({ error: error.message })
    return { results: data ?? [] }
  })
}
