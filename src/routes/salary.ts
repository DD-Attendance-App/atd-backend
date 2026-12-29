import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import { env } from '../config.js'
import { getDb } from '../db/supabase.js'
import { normalizeSalaryWorkingDays } from '../lib/salary-divisor.js'
import { aggregateSalaryTotals } from '../lib/salary-totals.js'
import {
  assertEmployeeWarehouseAccess,
  resolveWarehouseFilter,
} from '../lib/warehouse-scope.js'
import { payrollWriteHttpError } from '../lib/payroll-conflict.js'
import {
  loadPayrollMonthRow,
  payrollAttendanceStale,
  payrollEmployeeSalaryStale,
  payrollPreviewStale,
  payrollSaveStale,
} from '../services/payroll-guard.js'
import { patchEmployeeMonthlySalary } from '../services/employee-salary-patch.js'
import {
  computeEmployeeSalary,
  computeSalarySummaries,
  loadCompanySalaryWorkingDays,
  salaryToDbRow,
} from '../services/salary.js'
import { persistPayslipSnapshotOnFinalize } from '../services/payslip.js'
import { notifyEmployee } from '../services/notifications.js'
import { adminActor, writeAuditLog } from '../services/audit-log.js'

const periodSchema = z.object({
  month: z.number().int().min(1).max(12),
  year: z.number().int().min(2000),
})

const saveSchema = periodSchema.extend({
  extra_work_amount: z.number().min(0).default(0),
  other_deductions: z.number().min(0).default(0),
  paid_amount: z.number().min(0).default(0),
  expected_saved_at: z.string().nullish(),
  expected_attendance_fingerprint: z.string().min(1).nullish(),
  expected_payroll_preview_fingerprint: z.string().min(1),
  expected_employee_monthly_salary: z.number().nonnegative().nullish(),
  employee_monthly_salary: z.number().nonnegative().optional(),
})

type PayrollWriteResult =
  | { ok: true; salary: Awaited<ReturnType<typeof computeEmployeeSalary>> }
  | { ok: false; status: number; body: Record<string, unknown> }

async function onPayrollFinalized(opts: {
  companyId: string
  empId: string
  month: number
  year: number
  salary: Awaited<ReturnType<typeof computeEmployeeSalary>>
  actorUserId?: string | null
}) {
  try {
    await persistPayslipSnapshotOnFinalize({
      companyId: opts.companyId,
      employeeId: opts.empId,
      month: opts.month,
      year: opts.year,
      salary: opts.salary,
    })
  } catch {
    // snapshot optional if migration pending
  }
  const label = `${opts.month}/${opts.year}`
  await notifyEmployee({
    companyId: opts.companyId,
    employeeId: opts.empId,
    type: 'payroll_finalized',
    title: 'Salary finalized',
    body: `Your payslip for ${label} is ready to download.`,
    push: true,
    payload: { month: opts.month, year: opts.year },
  }).catch(() => undefined)
  await writeAuditLog({
    companyId: opts.companyId,
    category: 'payroll',
    action: 'finalize',
    entityType: 'monthly_salary',
    entityId: opts.empId,
    actorUserId: opts.actorUserId ?? null,
    metadata: { month: opts.month, year: opts.year, payable: opts.salary.payableAmount },
  }).catch(() => undefined)
}

async function auditPayrollSave(opts: {
  companyId: string
  empId: string
  month: number
  year: number
  actorUserId?: string | null
  actorLabel?: string | null
  existing: Awaited<ReturnType<typeof loadPayrollMonthRow>>
  paid_amount: number
  extra_work_amount: number
  other_deductions: number
  employee_monthly_salary?: number
  needsSalaryPatch: boolean
}) {
  const actor = { actorUserId: opts.actorUserId ?? null, actorLabel: opts.actorLabel ?? null }
  await writeAuditLog({
    companyId: opts.companyId,
    category: 'payroll',
    action: 'save',
    entityType: 'monthly_salary',
    entityId: opts.empId,
    ...actor,
    metadata: {
      month: opts.month,
      year: opts.year,
      extra_work_amount: opts.extra_work_amount,
      other_deductions: opts.other_deductions,
      paid_amount: opts.paid_amount,
    },
  }).catch(() => undefined)
  const prevPaid = Number(opts.existing?.paid_amount ?? 0)
  if (Math.abs(prevPaid - opts.paid_amount) > 0.001) {
    await writeAuditLog({
      companyId: opts.companyId,
      category: 'salary_payment',
      action: 'paid_amount_update',
      entityType: 'monthly_salary',
      entityId: opts.empId,
      ...actor,
      oldValues: { paid_amount: prevPaid },
      newValues: { paid_amount: opts.paid_amount },
      metadata: { month: opts.month, year: opts.year },
    }).catch(() => undefined)
  }
  if (opts.needsSalaryPatch && opts.employee_monthly_salary != null) {
    await writeAuditLog({
      companyId: opts.companyId,
      category: 'payroll',
      action: 'base_salary_override',
      entityType: 'employee',
      entityId: opts.empId,
      ...actor,
      newValues: { monthly_salary: opts.employee_monthly_salary },
      metadata: { month: opts.month, year: opts.year },
    }).catch(() => undefined)
  }
}

function payrollRpcRowPayload(row: ReturnType<typeof salaryToDbRow>): Record<string, unknown> {
  const { employee_id: _e, month: _m, year: _y, updated_at: _u, ...rest } = row
  return rest
}

function isMissingPayrollRpc(error: { message?: string; code?: string }): boolean {
  const msg = error.message ?? ''
  return error.code === 'PGRST202'
    || /upsert_payroll_month_v1/i.test(msg)
    || /Could not find the function/i.test(msg)
}

async function writePayrollMonthAtomic(opts: {
  companyId: string
  empId: string
  month: number
  year: number
  extra_work_amount: number
  other_deductions: number
  paid_amount: number
  is_finalized: boolean
  writeSalary: Awaited<ReturnType<typeof computeEmployeeSalary>>
  applyEmployeeSalaryPatch: boolean
  employee_monthly_salary?: number | null
}): Promise<
  | { ok: true }
  | { ok: false; missing: true }
  | { ok: false; status: number; body: Record<string, unknown> }
> {
  const row = salaryToDbRow(opts.writeSalary, { is_finalized: opts.is_finalized })
  const pRow = payrollRpcRowPayload(row)

  const db = getDb()
  if (typeof db.rpc !== 'function') {
    return { ok: false, missing: true }
  }

  let error: { message?: string; code?: string } | null = null
  try {
    const result = await db.rpc('upsert_payroll_month_v1', {
      p_company_id: opts.companyId,
      p_employee_id: opts.empId,
      p_month: opts.month,
      p_year: opts.year,
      p_extra_work: opts.extra_work_amount,
      p_other_deductions: opts.other_deductions,
      p_paid_amount: opts.paid_amount,
      p_is_finalized: opts.is_finalized,
      p_row: pRow,
      p_employee_monthly_salary: opts.applyEmployeeSalaryPatch ? opts.employee_monthly_salary : null,
    })
    error = result.error
  } catch {
    return { ok: false, missing: true }
  }

  if (!error) return { ok: true }
  if (isMissingPayrollRpc(error)) return { ok: false, missing: true }
  const mapped = payrollWriteHttpError(error)
  if (mapped) return { ok: false, status: mapped.status, body: mapped.body }
  return { ok: false, status: 500, body: { error: error.message ?? 'Payroll RPC failed' } }
}

async function upsertPayroll(opts: {
  empId: string
  companyId: string
  month: number
  year: number
  extra_work_amount: number
  other_deductions: number
  paid_amount: number
  expected_saved_at?: string | null
  expected_attendance_fingerprint?: string | null
  expected_payroll_preview_fingerprint?: string | null
  expected_employee_monthly_salary?: number | null
  employee_monthly_salary?: number
  finalize?: boolean
  actorUserId?: string | null
  actorLabel?: string | null
}): Promise<PayrollWriteResult> {
  const {
    empId, companyId, month, year,
    extra_work_amount, other_deductions, paid_amount,
    expected_saved_at,
    expected_attendance_fingerprint,
    expected_payroll_preview_fingerprint,
    expected_employee_monthly_salary,
    employee_monthly_salary,
    finalize,
    actorUserId,
    actorLabel,
  } = opts

  const existing = await loadPayrollMonthRow(companyId, empId, month, year)
  if (existing?.is_finalized) {
    return {
      ok: false,
      status: 409,
      body: { error: 'Finalized payroll cannot be changed. Reopen the month first.' },
    }
  }
  if (payrollSaveStale(existing, expected_saved_at)) {
    return {
      ok: false,
      status: 409,
      body: {
        error: 'Payroll was updated elsewhere. Reload and save again with the latest figures.',
        reason: 'stale',
      },
    }
  }

  let salary = await computeEmployeeSalary({
    employeeId: empId,
    companyId,
    month,
    year,
    additionalWork: extra_work_amount,
    otherDeductions: other_deductions,
    paidAmount: paid_amount,
  })

  if (payrollPreviewStale(salary.payrollPreviewFingerprint ?? '', expected_payroll_preview_fingerprint)) {
    return {
      ok: false,
      status: 409,
      body: {
        error: 'Payroll inputs changed (attendance, advances, rates, or settings). Reload and save again.',
        reason: 'preview',
      },
    }
  }

  if (payrollAttendanceStale(salary.attendanceFingerprint ?? '', expected_attendance_fingerprint)) {
    return {
      ok: false,
      status: 409,
      body: {
        error: 'Attendance changed since you opened this payroll. Reload and save again.',
        reason: 'attendance',
      },
    }
  }

  if (payrollEmployeeSalaryStale(salary.employee.monthly_salary, expected_employee_monthly_salary)) {
    return {
      ok: false,
      status: 409,
      body: {
        error: 'Employee base salary changed elsewhere. Reload and save again.',
        reason: 'employee_salary',
      },
    }
  }

  const needsSalaryPatch = employee_monthly_salary != null
    && Math.abs(employee_monthly_salary - salary.employee.monthly_salary) > 0.001

  let writeSalary = salary
  if (needsSalaryPatch) {
    writeSalary = await computeEmployeeSalary({
      employeeId: empId,
      companyId,
      month,
      year,
      additionalWork: extra_work_amount,
      otherDeductions: other_deductions,
      paidAmount: paid_amount,
      monthlySalaryOverride: employee_monthly_salary,
    })
  }

  const is_finalized = finalize ? true : existing?.is_finalized ?? false
  const atomic = await writePayrollMonthAtomic({
    companyId,
    empId,
    month,
    year,
    extra_work_amount,
    other_deductions,
    paid_amount,
    is_finalized,
    writeSalary,
    employee_monthly_salary,
    applyEmployeeSalaryPatch: needsSalaryPatch,
  })
  if (atomic.ok) {
    const saved = await computeEmployeeSalary({
      employeeId: empId,
      companyId,
      month,
      year,
      additionalWork: extra_work_amount,
      otherDeductions: other_deductions,
      paidAmount: paid_amount,
    })
    if (finalize) {
      await onPayrollFinalized({ companyId, empId, month, year, salary: saved, actorUserId })
    } else {
      await auditPayrollSave({
        companyId, empId, month, year, actorUserId, actorLabel, existing,
        paid_amount, extra_work_amount, other_deductions, employee_monthly_salary, needsSalaryPatch,
      })
    }
    return { ok: true, salary: saved }
  }

  if (!('missing' in atomic && atomic.missing)) {
    const err = atomic as { ok: false; status: number; body: Record<string, unknown> }
    return { ok: false, status: err.status, body: err.body }
  }

  if (env.TENANT_MODE) {
    return {
      ok: false,
      status: 503,
      body: {
        error: 'Payroll save is unavailable until migration v8-payroll-atomic-upsert (upsert_payroll_month_v1) is applied.',
        reason: 'payroll_rpc_missing',
      },
    }
  }

  if (needsSalaryPatch) {
    try {
      await patchEmployeeMonthlySalary(companyId, empId, employee_monthly_salary!)
    } catch (e) {
      return {
        ok: false,
        status: 400,
        body: { error: e instanceof Error ? e.message : 'Could not update employee salary' },
      }
    }
    writeSalary = await computeEmployeeSalary({
      employeeId: empId,
      companyId,
      month,
      year,
      additionalWork: extra_work_amount,
      otherDeductions: other_deductions,
      paidAmount: paid_amount,
    })
  }

  const row = {
    ...salaryToDbRow(writeSalary, { is_finalized }),
    company_id: companyId,
  }
  const { error } = await getDb()
    .from('monthly_salary')
    .upsert(row, { onConflict: 'employee_id,month,year' })
  if (error) {
    const mapped = payrollWriteHttpError(error)
    if (mapped) return { ok: false, ...mapped }
    return { ok: false, status: 500, body: { error: error.message } }
  }

  const saved = await computeEmployeeSalary({
    employeeId: empId,
    companyId,
    month,
    year,
    additionalWork: extra_work_amount,
    otherDeductions: other_deductions,
    paidAmount: paid_amount,
  })
  if (finalize) {
    await onPayrollFinalized({ companyId, empId, month, year, salary: saved, actorUserId })
  } else {
    await auditPayrollSave({
      companyId, empId, month, year, actorUserId, actorLabel, existing,
      paid_amount, extra_work_amount, other_deductions, employee_monthly_salary, needsSalaryPatch,
    })
  }
  return { ok: true, salary: saved }
}

export const salaryRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('preHandler', app.authenticateAdmin)

  app.get('/api/admin/payroll/settings', {
    preHandler: [app.requirePermission('salary:view')],
  }, async (req, reply) => {
    const companyId = req.admin!.company_id
    if (!companyId) return reply.code(403).send({ error: 'Select a company first.' })
    const salary_working_days = await loadCompanySalaryWorkingDays(companyId)
    return { salary_working_days }
  })

  app.patch('/api/admin/payroll/settings', {
    preHandler: [app.requirePermission('salary:edit')],
  }, async (req, reply) => {
    const companyId = req.admin!.company_id
    if (!companyId) return reply.code(403).send({ error: 'Select a company first.' })
    const schema = z.object({
      salary_working_days: z.number().int().min(1).max(31),
    })
    const parsed = schema.safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: 'Check the submitted values.' })
    const salary_working_days = normalizeSalaryWorkingDays(parsed.data.salary_working_days)
    const { data: before } = await getDb().from('companies').select('salary_working_days').eq('id', companyId).maybeSingle()
    const { error } = await getDb()
      .from('companies')
      .update({ salary_working_days, updated_at: new Date().toISOString() })
      .eq('id', companyId)
    if (error) {
      if (/salary_working_days|column/i.test(error.message)) {
        return reply.code(503).send({ error: 'Payroll settings are not available on this database yet.' })
      }
      return reply.code(500).send({ error: error.message })
    }
    const actor = adminActor(req)
    await writeAuditLog({
      companyId,
      category: 'company_settings',
      action: 'payroll_divisor_update',
      ...actor,
      oldValues: { salary_working_days: before?.salary_working_days },
      newValues: { salary_working_days },
    }).catch(() => undefined)
    return { salary_working_days }
  })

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
    const companyId = req.admin!.company_id
    if (!companyId) return reply.code(403).send({ error: 'Select a company first.' })
    let empQuery = db.from('employees')
      .select('id, emp_code, name, monthly_salary, warehouse_id, warehouses(id, code, name)')
      .eq('company_id', companyId).eq('is_active', true)
      .order('emp_code')
    if (scope.filterIds?.length === 1) empQuery = empQuery.eq('warehouse_id', scope.filterIds[0])
    else if (scope.filterIds && scope.filterIds.length > 1) empQuery = empQuery.in('warehouse_id', scope.filterIds)
    const { data: employees, error } = await empQuery
    if (error) return reply.code(500).send({ error: error.message })

    try {
      const rows = employees ?? []
      const salaries = await computeSalarySummaries(rows.map(emp => emp.id), companyId, month, year)
      const summaries = rows.map((emp, index) => {
        const salary = salaries[index]
        const wh = emp.warehouses
        const warehouse = Array.isArray(wh) ? wh[0] : wh
        return {
          ...salary,
          employee: {
            ...salary.employee,
            warehouse_id: emp.warehouse_id ?? null,
            warehouse: warehouse ?? null,
          },
        }
      })

      const totals = aggregateSalaryTotals(summaries)

      return {
        month,
        year,
        summaries,
        totals,
      }
    } catch {
      return reply.code(503).send({
        error: 'Could not verify salary for every employee this month. Check attendance codes and retry.',
      })
    }
  })

  app.get('/api/admin/salary/:empId', {
    preHandler: [app.requirePermission('salary:view')],
  }, async (req, reply) => {
    const { empId } = req.params as { empId: string }
    const access = await assertEmployeeWarehouseAccess(req, reply, empId)
    if (!access.ok) return
    const q = req.query as { month?: string; year?: string; monthly_salary?: string }
    const month = Number(q.month)
    const year = Number(q.year)
    if (!month || !year) return reply.code(400).send({ error: 'month and year required' })
    if (q.monthly_salary != null && q.monthly_salary.trim() === '') {
      return reply.code(400).send({ error: 'monthly_salary must be a non-negative number.' })
    }
    const previewSalary = q.monthly_salary == null
      ? undefined
      : Number(q.monthly_salary)
    if (previewSalary != null && (!Number.isFinite(previewSalary) || previewSalary < 0)) {
      return reply.code(400).send({ error: 'monthly_salary must be a non-negative number.' })
    }

    try {
      const companyId = req.admin!.company_id
      const current = await computeEmployeeSalary({ employeeId: empId, companyId, month, year })
      const salary = previewSalary != null && !current.isFinalized
        ? await computeEmployeeSalary({
          employeeId: empId, companyId, month, year, monthlySalaryOverride: previewSalary,
        })
        : current
      let advQ = getDb()
        .from('advance_payments')
        .select('*')
        .eq('employee_id', empId)
        .order('date', { ascending: false })
      if (companyId) advQ = advQ.eq('company_id', companyId)
      const { data: advances } = await advQ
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
    const parsed = saveSchema.safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: 'Check the submitted values.' })

    const companyId = req.admin!.company_id
    if (!companyId || access.company_id !== companyId) return reply.code(403).send({ error: 'Company access required' })

    try {
      const body = parsed.data
      const actor = adminActor(req)
      const result = await upsertPayroll({ empId, companyId, ...body, ...actor })
      if (!result.ok) return reply.code(result.status).send(result.body)
      return { success: true, salary: result.salary }
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : 'Save failed' })
    }
  })

  app.post('/api/admin/salary/:empId/finalize', {
    preHandler: [app.requirePermission('salary:edit')],
  }, async (req, reply) => {
    const { empId } = req.params as { empId: string }
    const access = await assertEmployeeWarehouseAccess(req, reply, empId)
    if (!access.ok) return
    const parsed = saveSchema.safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: 'Check the submitted values.' })
    const companyId = req.admin!.company_id
    if (!companyId || access.company_id !== companyId) return reply.code(403).send({ error: 'Company access required' })
    try {
      const body = parsed.data
      const actor = adminActor(req)
      const result = await upsertPayroll({ empId, companyId, ...body, finalize: true, ...actor })
      if (!result.ok) return reply.code(result.status).send(result.body)
      return { success: true, salary: result.salary }
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : 'Finalize failed' })
    }
  })

  app.post('/api/admin/salary/:empId/unfinalize', {
    preHandler: [app.requirePermission('payroll:reopen')],
  }, async (req, reply) => {
    const { empId } = req.params as { empId: string }
    const access = await assertEmployeeWarehouseAccess(req, reply, empId)
    if (!access.ok) return
    const parsed = periodSchema.extend({
      reason: z.string().trim().min(1).max(500),
      expected_updated_at: z.string().min(1),
    }).safeParse(req.body)
    if (!parsed.success) {
      const missingRevision = !req.body || typeof req.body !== 'object' || !('expected_updated_at' in req.body) || !(req.body as { expected_updated_at?: unknown }).expected_updated_at
      return reply.code(400).send({
        error: missingRevision ? 'Expected payroll revision is required.' : 'A reopening reason is required.',
      })
    }
    const companyId = req.admin!.company_id
    if (!companyId || access.company_id !== companyId) return reply.code(403).send({ error: 'Company access required' })
    const { month, year, reason, expected_updated_at } = parsed.data
    const existing = await loadPayrollMonthRow(companyId, empId, month, year)
    if (!existing?.is_finalized) {
      return reply.code(400).send({ error: 'Payroll is not finalized for this month.' })
    }
    const actor = adminActor(req)
    const { data, error } = await getDb().rpc('reopen_payroll_month_v1', {
      p_company_id: companyId,
      p_employee_id: empId,
      p_month: month,
      p_year: year,
      p_reason: reason,
      p_expected_updated_at: expected_updated_at,
      p_actor_user_id: actor.actorUserId,
      p_actor_label: actor.actorLabel,
    })
    if (error || !data) {
      const mapped = payrollWriteHttpError(error ?? { message: 'Payroll reopen failed' })
      if (mapped) return reply.code(mapped.status).send(mapped.body)
      if (error && /Reopening reason is required/i.test(error.message)) {
        return reply.code(400).send({ error: 'A reopening reason is required.' })
      }
      if (error && /Expected payroll revision is required/i.test(error.message)) {
        return reply.code(400).send({ error: 'Expected payroll revision is required.' })
      }
      if (error && /not finalized|Payroll changed/i.test(error.message)) {
        return reply.code(409).send({ error: error.message })
      }
      return reply.code(503).send({ error: 'Payroll could not be reopened. Snapshot and audit were not committed separately.' })
    }
    const refreshed = await computeEmployeeSalary({ employeeId: empId, companyId, month, year })
    return { success: true, salary: refreshed }
  })
}
