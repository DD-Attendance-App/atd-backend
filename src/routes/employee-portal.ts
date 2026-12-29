import type { FastifyPluginAsync } from 'fastify'
import { companyLocalClock } from '../lib/company-local-time.js'
import { resolveWorkTimeZone } from '../lib/workforce-local-time.js'
import { getDb } from '../db/supabase.js'
import { computeEmployeeSalary } from '../services/salary.js'

const PRESENT_LIKE = new Set(['P', '2P', 'OT', '2OT', '3OT'])

export const employeePortalRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('preHandler', app.authenticateEmployee)

  app.get('/api/employee/dashboard', async (req, reply) => {
    const empId = req.employee!.id
    const company = req.employee!.company_id
    if (!company) return reply.code(403).send({ error: 'Company missing' })
    const timezone = await resolveWorkTimeZone(company, req.employee!.warehouse_id ?? null)
    const today = companyLocalClock(timezone).date
    const month = Number(today.slice(5, 7))
    const year = Number(today.slice(0, 4))
    const db = getDb()

    const [
      { data: employee, error: e1 },
      { data: todayAtt, error: todayError },
      { data: monthAtt, error: e2 },
      { data: advances, error: e3 },
    ] = await Promise.all([
      db.from('employees').select('id, emp_code, name, monthly_salary').eq('company_id', company).eq('id', empId).maybeSingle(),
      db.from('attendance_records').select('status').eq('company_id', company).eq('employee_id', empId).eq('date', today).maybeSingle(),
      db.from('attendance_records').select('date, status').eq('company_id', company).eq('employee_id', empId).eq('month', month).eq('year', year),
      db.from('advance_payments').select('id, amount, date, description, deduct_month, deduct_year')
        .eq('company_id', company).eq('employee_id', empId).order('date', { ascending: false }).limit(5),
    ])

    if (todayError) return reply.code(503).send({ error: 'Could not verify today’s attendance.' })
    if (e1) return reply.code(500).send({ error: e1.message })
    if (!employee) return reply.code(404).send({ error: 'Employee not found' })
    if (e2) return reply.code(500).send({ error: e2.message })
    if (e3) return reply.code(500).send({ error: e3.message })

    let salarySummary = null
    try {
      const salary = await computeEmployeeSalary({ employeeId: empId, month, year })
      salarySummary = {
        payableAmount: salary.payableAmount,
        paidAmount: salary.paidAmount,
        balanceAmount: salary.balanceAmount,
        additionalWork: salary.additionalWork,
        advanceTotal: salary.advanceTotal,
        presentDays: salary.presentDays,
        absentDays: salary.absentDays,
        halfDays: salary.halfDays,
        grossEarning: salary.grossEarning,
      }
    } catch {
      salarySummary = null
    }

    const presentDays = (monthAtt ?? []).filter(r => PRESENT_LIKE.has(r.status)).length
    const absentDays = (monthAtt ?? []).filter(r => r.status === 'A').length
    const halfDays = (monthAtt ?? []).filter(r => r.status === 'H').length

    return {
      today,
      month,
      year,
      employee: {
        id: employee.id,
        emp_code: employee.emp_code,
        name: employee.name,
        monthly_salary: Number(employee.monthly_salary),
      },
      todayStatus: todayAtt?.status ?? null,
      presentDays,
      absentDays,
      halfDays,
      monthRecords: monthAtt ?? [],
      salary: salarySummary,
      advances: advances ?? [],
    }
  })

  app.get('/api/employee/attendance', async (req, reply) => {
    const q = req.query as { month?: string; year?: string }
    const month = Number(q.month)
    const year = Number(q.year)
    if (!month || !year) return reply.code(400).send({ error: 'month and year required' })

    const { data, error } = await getDb()
      .from('attendance_records')
      .select('*')
      .eq('employee_id', req.employee!.id)
      .eq('month', month)
      .eq('year', year)
      .order('date')

    if (error) return reply.code(500).send({ error: error.message })
    return { records: data ?? [] }
  })

  app.get('/api/employee/salary', async (req, reply) => {
    const q = req.query as { month?: string; year?: string }
    const month = Number(q.month)
    const year = Number(q.year)
    if (!month || !year) return reply.code(400).send({ error: 'month and year required' })

    try {
      const salary = await computeEmployeeSalary({
        employeeId: req.employee!.id,
        month,
        year,
      })
      return { salary }
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : 'Failed' })
    }
  })

  /** Yearly / period leave bonus — separate from monthly salary (paid once per rule period). */
  app.get('/api/employee/leave-bonus', async (req, reply) => {
    const empId = req.employee!.id
    const db = getDb()
    const { data: employee, error } = await db.from('employees').select('company_id').eq('id', empId).single()
    const companyId = employee?.company_id
    if (error || !companyId) return reply.code(500).send({ error: 'Unable to load leave bonuses.' })
    const [{ data: bonuses, error: e1 }, { data: rules, error: e2 }] = await Promise.all([
      db.from('employee_period_bonuses')
        .select('id, leave_days, eligible, bonus_amount, notes, finalized_at, created_at, leave_bonus_rules!inner(code, label, period_type, period_start, period_end, max_leave_days, bonus_amount)')
        .eq('employee_id', empId).eq('company_id', companyId).eq('leave_bonus_rules.company_id', companyId)
        .order('created_at', { ascending: false }),
      db.from('leave_bonus_rules')
        .select('id, code, label, period_type, period_start, period_end, max_leave_days, bonus_amount, is_active')
        .eq('company_id', companyId).eq('is_active', true)
        .order('period_end', { ascending: false }),
    ])
    if (e1 && !/does not exist|schema cache/i.test(e1.message)) {
      return reply.code(500).send({ error: e1.message })
    }
    if (e2 && !/does not exist|schema cache/i.test(e2.message)) {
      return reply.code(500).send({ error: e2.message })
    }
    return {
      note: 'Yearly leave bonus is paid once per period — not part of monthly salary.',
      bonuses: bonuses ?? [],
      activeRules: rules ?? [],
    }
  })
}
