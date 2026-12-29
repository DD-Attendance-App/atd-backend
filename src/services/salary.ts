import { getDb } from '../db/supabase.js'
import { buildAttendanceFingerprint } from '../lib/attendance-fingerprint.js'
import { buildPayrollPreviewFingerprint } from '../lib/payroll-preview-fingerprint.js'
import { calculateSalary, type SalaryCalculation } from '../lib/salary-calculator.js'
import { normalizeSalaryWorkingDays } from '../lib/salary-divisor.js'
import { loadWorkforcePolicy } from './workforce-policy.js'

type SalaryOptions = {
  employeeId: string
  // Only an authenticated employee's self-service call has no admin context.
  companyId?: string | null
  includeDayAmounts?: boolean
  month: number
  year: number
  additionalWork?: number
  otherDeductions?: number
  paidAmount?: number
  /** Use when saving a new base salary in the same request (row not written yet). */
  monthlySalaryOverride?: number
}

export async function loadCompanySalaryWorkingDays(companyId: string): Promise<number> {
  const { data, error } = await getDb()
    .from('companies')
    .select('salary_working_days')
    .eq('id', companyId)
    .maybeSingle()
  if (error) return normalizeSalaryWorkingDays(undefined)
  return normalizeSalaryWorkingDays(data?.salary_working_days)
}

async function readCompanyInputs(companyId: string, opts: Pick<SalaryOptions, 'month' | 'year'>) {
  const db = getDb()
  const monthStart = `${opts.year}-${String(opts.month).padStart(2, '0')}-01`
  const inputs = await Promise.all([
    db.from('attendance_settings').select('company_id, code, calc_type, fixed_amount, multiplier')
      .eq('company_id', companyId).eq('is_active', true),
    db.from('companies').select('salary_working_days').eq('id', companyId).maybeSingle(),
    loadWorkforcePolicy(companyId, monthStart).catch(() => null),
  ])
  if (inputs[0].error || inputs[1].error) throw new Error('Unable to load salary data. Please retry.')
  return inputs
}

type CompanyInputs = Awaited<ReturnType<typeof readCompanyInputs>>

async function readSalaryInputs(opts: SalaryOptions, shared?: CompanyInputs) {
  const db = getDb()
  const { data: employee, error } = await db.from('employees')
    .select('id, emp_code, name, monthly_salary, company_id').eq('id', opts.employeeId).single()
  const companyId = employee?.company_id
  if (error || !employee || employee.id !== opts.employeeId || !companyId?.trim()
    || (opts.companyId !== undefined && opts.companyId !== companyId)) return null

  const inputs = await Promise.all([
    shared ?? readCompanyInputs(companyId, opts),
    db.from('attendance_records').select('date, status, ot_hours, revision, updated_at').eq('company_id', companyId)
      .eq('employee_id', opts.employeeId).eq('month', opts.month).eq('year', opts.year),
    // Hosted advance_payments has created_at only (no updated_at). Selecting a missing
    // column makes PostgREST fail the whole salary/dashboard load path.
    db.from('advance_payments').select('id, amount, created_at').eq('company_id', companyId)
      .eq('employee_id', opts.employeeId).eq('deduct_month', opts.month).eq('deduct_year', opts.year),
    db.from('employee_type_overrides').select('type_code, override_amount, override_multiplier')
      .eq('employee_id', opts.employeeId),
    db.from('monthly_salary').select(
      `extra_work_amount, other_deductions, paid_amount, is_finalized, updated_at, total_working_days,
      present_days, absent_days, half_days, extra_days, base_salary, per_day_rate,
      absent_deduction, halfday_deduction, ot_amount, advance_total, gross_earning,
      payable_amount, balance_amount`,
    ).eq('company_id', companyId)
      .eq('employee_id', opts.employeeId).eq('month', opts.month).eq('year', opts.year).maybeSingle(),
  ])
  if (inputs[1].error || inputs[2].error || inputs[3].error || inputs[4].error) return null
  const [
    [{ data: settings }, { data: company }, wfPolicy],
    { data: attendance },
    { data: advances },
    { data: overrides },
    { data: saved },
  ] = inputs
  if (!attendance || !advances || !settings || !overrides) return null

  const codes = new Set(settings.map(s => s.code))
  if (settings.some(s => s.company_id !== companyId) || codes.size !== settings.length
    || new Set(overrides.map(o => o.type_code)).size !== overrides.length
    || attendance.some(r => !codes.has(r.status))) return null

  const workingDays = normalizeSalaryWorkingDays(company?.salary_working_days)
  const monthStart = `${opts.year}-${String(opts.month).padStart(2, '0')}-01`
  const monthEnd = new Date(Date.UTC(opts.year, opts.month, 0)).toISOString().slice(0, 10)

  let overtimeRows: Array<{ work_date: string; hours: number; status: string; reviewed_at?: string | null }> = []
  if (wfPolicy?.workforce_management_enabled && wfPolicy.overtime_workflow_enabled) {
    const { data: ot } = await db.from('overtime_entries')
      .select('work_date, hours, status, reviewed_at')
      .eq('company_id', companyId)
      .eq('employee_id', opts.employeeId)
      .gte('work_date', monthStart)
      .lte('work_date', monthEnd)
    overtimeRows = (ot ?? []) as typeof overtimeRows
  }

  const attendanceFingerprint = buildAttendanceFingerprint(attendance)
  const payrollPreviewFingerprint = buildPayrollPreviewFingerprint({
    attendance,
    advances,
    settings,
    overrides,
    salaryWorkingDays: workingDays,
    employeeMonthlySalary: Number(employee.monthly_salary),
    overtime: overtimeRows,
    workforcePolicy: wfPolicy?.workforce_management_enabled ? {
      effectiveFrom: wfPolicy.effective_from,
      overtimePayrollMode: wfPolicy.overtime_payroll_mode,
      overtimeHourlyRate: wfPolicy.overtime_hourly_rate,
    } : undefined,
  })

  return {
    employee,
    companyId,
    attendance,
    attendanceFingerprint,
    payrollPreviewFingerprint,
    advances,
    settings,
    overrides,
    saved,
    workingDays,
    wfPolicy,
    overtimeRows,
  }
}

function applyFinalizedSnapshot(calc: SalaryCalculation, saved: Record<string, unknown> | null): SalaryCalculation {
  if (!saved?.is_finalized) return calc
  const n = (key: string) => Number(saved[key] ?? 0)
  return {
    ...calc,
    employee: {
      ...calc.employee,
      monthly_salary: n('base_salary') || calc.employee.monthly_salary,
    },
    totalWorkingDays: normalizeSalaryWorkingDays(saved.total_working_days),
    perDay: n('per_day_rate'),
    presentDays: n('present_days'),
    absentDays: n('absent_days'),
    halfDays: n('half_days'),
    extraDays: n('extra_days'),
    absentDeduction: n('absent_deduction'),
    halfdayDeduction: n('halfday_deduction'),
    bonusTotal: n('ot_amount'),
    otAmount: n('ot_amount'),
    grossEarning: n('gross_earning'),
    additionalWork: n('extra_work_amount'),
    advanceTotal: n('advance_total'),
    otherDeductions: n('other_deductions'),
    payableAmount: n('payable_amount'),
    paidAmount: n('paid_amount'),
    balanceAmount: n('balance_amount'),
    overpaidAmount: Math.max(0, n('paid_amount') - n('payable_amount')),
    isFinalized: true,
    savedAt: (saved.updated_at as string | null) ?? null,
  }
}

export async function computeEmployeeSalary(opts: SalaryOptions): Promise<SalaryCalculation> {
  return calculateEmployeeSalary(opts)
}

/** One company/month per request. Never retain payroll inputs across requests. */
export async function computeSalarySummaries(employeeIds: string[], companyId: string, month: number, year: number) {
  if (!employeeIds.length) return []
  const shared = await readCompanyInputs(companyId, { month, year })
  const summaries: SalaryCalculation[] = []
  const batchSize = 6
  for (let start = 0; start < employeeIds.length; start += batchSize) {
    const batch = employeeIds.slice(start, start + batchSize)
    summaries.push(...await Promise.all(batch.map(employeeId =>
      calculateEmployeeSalary({ employeeId, companyId, month, year }, shared),
    )))
  }
  return summaries
}

async function calculateEmployeeSalary(opts: SalaryOptions, shared?: CompanyInputs): Promise<SalaryCalculation> {
  const inputs = await readSalaryInputs(opts, shared).catch(() => null)
  if (!inputs) throw new Error('Unable to load salary data. Please retry.')
  const {
    employee, attendance, advances, settings, overrides, saved, workingDays,
    attendanceFingerprint, payrollPreviewFingerprint, wfPolicy, overtimeRows,
  } = inputs
  const advanceTotal = advances.reduce((s, a) => s + Number(a.amount), 0)

  const monthlySalary = opts.monthlySalaryOverride ?? Number(employee.monthly_salary)

  const hourOtDates = new Set<string>()
  const approvedHours = (overtimeRows ?? [])
    .filter(r => r.status === 'approved')
    .reduce((s, r) => {
      hourOtDates.add(r.work_date)
      return s + Number(r.hours ?? 0)
    }, 0)

  const payrollOt = wfPolicy?.workforce_management_enabled
    && wfPolicy.overtime_workflow_enabled
    && wfPolicy.overtime_payroll_mode !== 'legacy_status'
    && (wfPolicy.overtime_hourly_rate ?? 0) > 0
    ? {
        mode: wfPolicy.overtime_payroll_mode,
        hourlyRate: wfPolicy.overtime_hourly_rate!,
        hourOtDates,
        approvedOtHours: approvedHours,
      }
    : undefined

  const live = calculateSalary({
    employee: {
      id: employee.id,
      emp_code: employee.emp_code,
      name: employee.name,
      monthly_salary: monthlySalary,
    },
    records: attendance,
    payrollOt,
    includeDayAmounts: opts.includeDayAmounts,
    settings: settings.map(s => ({
      code: s.code,
      calc_type: s.calc_type,
      fixed_amount: Number(s.fixed_amount ?? 0),
      multiplier: Number(s.multiplier ?? 1),
    })),
    overrides: overrides.map(o => ({
      type_code: o.type_code,
      override_amount: o.override_amount == null ? null : Number(o.override_amount),
      override_multiplier: o.override_multiplier == null ? null : Number(o.override_multiplier),
    })),
    advanceTotal,
    additionalWork: opts.additionalWork ?? Number(saved?.extra_work_amount ?? 0),
    otherDeductions: opts.otherDeductions ?? Number(saved?.other_deductions ?? 0),
    paidAmount: opts.paidAmount ?? Number(saved?.paid_amount ?? 0),
    month: opts.month,
    year: opts.year,
    workingDays,
    isFinalized: !!saved?.is_finalized,
    savedAt: (saved?.updated_at as string | null) ?? null,
  })

  return applyFinalizedSnapshot({
    ...live,
    attendanceFingerprint,
    payrollPreviewFingerprint,
  }, saved)
}

export function salaryToDbRow(
  salary: SalaryCalculation,
  extras?: { is_finalized?: boolean },
) {
  return {
    employee_id: salary.employee.id,
    month: salary.month,
    year: salary.year,
    total_working_days: salary.totalWorkingDays,
    present_days: salary.presentDays,
    absent_days: salary.absentDays,
    half_days: salary.halfDays,
    extra_days: salary.extraDays,
    base_salary: salary.employee.monthly_salary,
    per_day_rate: salary.perDay,
    absent_deduction: salary.absentDeduction,
    halfday_deduction: salary.halfdayDeduction,
    ot_amount: salary.otAmount,
    extra_work_amount: salary.additionalWork,
    advance_total: salary.advanceTotal,
    other_deductions: salary.otherDeductions,
    gross_earning: salary.grossEarning,
    payable_amount: salary.payableAmount,
    paid_amount: salary.paidAmount,
    balance_amount: salary.balanceAmount,
    updated_at: new Date().toISOString(),
    ...(extras?.is_finalized !== undefined ? { is_finalized: extras.is_finalized } : {}),
  }
}
