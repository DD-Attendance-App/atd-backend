import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import { getDb } from '../db/supabase.js'
import { computeEmployeeSalary, salaryToDbRow } from '../services/salary.js'
import {
  applyAdminCompanyEq,
  assertEmployeeWarehouseAccess,
  resolveWarehouseFilter,
} from '../lib/warehouse-scope.js'

export const salaryRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('preHandler', app.authenticateAdmin)

  app.get('/api/admin/salary', {
    preHandler: [app.requirePermission('salary:view')],
  }, async (req, reply) => {
    const q = req.query as { month?: string; year?: string; warehouse_id?: string }
    const month = Number(q.month)
    const year = Number(q.year)
    if (!month || !year) return reply.code(400).send({ error: 'month and year required' })

    const scope = resolveWarehouseFilter(req.admin!, q.warehouse_id, reply)
    if (!scope.ok) return

    const db = getDb()
    let empQuery = applyAdminCompanyEq(
      db
        .from('employees')
        .select('id, emp_code, name, monthly_salary, warehouse_id, warehouses(id, code, name)')
        .eq('is_active', true)
        .order('emp_code'),
      req.admin!,
    )
    if (scope.filterIds?.length === 1) empQuery = empQuery.eq('warehouse_id', scope.filterIds[0])
    else if (scope.filterIds && scope.filterIds.length > 1) empQuery = empQuery.in('warehouse_id', scope.filterIds)
    const { data: employees, error } = await empQuery
    if (error) return reply.code(500).send({ error: error.message })

    const summaries = []
    for (const emp of employees ?? []) {
      const salary = await computeEmployeeSalary({ employeeId: emp.id, month, year })
      const wh = emp.warehouses
      const warehouse = Array.isArray(wh) ? wh[0] : wh
      summaries.push({
        ...salary,
        employee: {
          ...salary.employee,
          warehouse_id: emp.warehouse_id ?? null,
          warehouse: warehouse ?? null,
        },
      })
    }

    return {
      month,
      year,
      summaries,
      totals: {
        payable: summaries.reduce((s, r) => s + r.payableAmount, 0),
        paid: summaries.reduce((s, r) => s + r.paidAmount, 0),
        balance: summaries.reduce((s, r) => s + r.balanceAmount, 0),
      },
    }
  })

  app.get('/api/admin/salary/:empId', {
    preHandler: [app.requirePermission('salary:view')],
  }, async (req, reply) => {
    const { empId } = req.params as { empId: string }
    const access = await assertEmployeeWarehouseAccess(req, reply, empId)
    if (!access.ok) return
    const q = req.query as { month?: string; year?: string }
    const month = Number(q.month)
    const year = Number(q.year)
    if (!month || !year) return reply.code(400).send({ error: 'month and year required' })

    try {
      const salary = await computeEmployeeSalary({ employeeId: empId, month, year })
      const { data: advances } = await getDb()
        .from('advance_payments')
        .select('*')
        .eq('employee_id', empId)
        .order('date', { ascending: false })
      return { salary, advances: advances ?? [] }
    } catch (e) {
      return reply.code(404).send({ error: e instanceof Error ? e.message : 'Not found' })
    }
  })

  app.post('/api/admin/salary/:empId', {
    preHandler: [app.requirePermission('salary:edit')],
  }, async (req, reply) => {
    const { empId } = req.params as { empId: string }
    const access = await assertEmployeeWarehouseAccess(req, reply, empId)
    if (!access.ok) return
    const schema = z.object({
      month: z.number().int().min(1).max(12),
      year: z.number().int().min(2000),
      extra_work_amount: z.number().min(0).default(0),
      other_deductions: z.number().min(0).default(0),
      paid_amount: z.number().min(0).default(0),
    })
    const parsed = schema.safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() })

    const { month, year, extra_work_amount, other_deductions, paid_amount } = parsed.data

    try {
      const salary = await computeEmployeeSalary({
        employeeId: empId,
        month,
        year,
        additionalWork: extra_work_amount,
        otherDeductions: other_deductions,
        paidAmount: paid_amount,
      })

      const row = salaryToDbRow(salary)
      const { error } = await getDb()
        .from('monthly_salary')
        .upsert(row, { onConflict: 'employee_id,month,year' })

      if (error) return reply.code(500).send({ error: error.message })
      return { success: true, salary }
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : 'Save failed' })
    }
  })
}
