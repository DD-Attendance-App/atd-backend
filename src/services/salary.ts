import { getDb } from '../db/supabase.js'
import { calculateSalary, type SalaryCalculation } from '../lib/salary-calculator.js'

type SalaryOptions = {
  employeeId: string
  month: number
  year: number
  additionalWork?: number
  otherDeductions?: number
  paidAmount?: number
}

async function readSalaryInputs(opts: SalaryOptions) {
  const db = getDb()
  return Promise.all([
    db.from('employees').select('id, emp_code, name, monthly_salary').eq('id', opts.employeeId).single(),
    db.from('attendance_records').select('status')
      .eq('employee_id', opts.employeeId).eq('month', opts.month).eq('year', opts.year),
    db.from('advance_payments').select('amount')
      .eq('employee_id', opts.employeeId).eq('deduct_month', opts.month).eq('deduct_year', opts.year),
    db.from('attendance_settings').select('code, calc_type, fixed_amount, multiplier').eq('is_active', true),
    db.from('employee_type_overrides').select('type_code, override_amount, override_multiplier')
      .eq('employee_id', opts.employeeId),
    db.from('monthly_salary').select('extra_work_amount, other_deductions, paid_amount')
      .eq('employee_id', opts.employeeId).eq('month', opts.month).eq('year', opts.year).maybeSingle(),
  ])
}

export async function computeEmployeeSalary(opts: SalaryOptions): Promise<SalaryCalculation> {
  const inputs = await readSalaryInputs(opts).catch(() => null)
  if (!inputs || inputs.some(result => result.error)) {
    throw new Error('Unable to load salary data. Please retry.')
  }
  const [
    { data: employee },
    { data: attendance },
    { data: advances },
    { data: settings },
    { data: overrides },
    { data: saved },
  ] = inputs
  if (!employee) throw new Error('Employee not found')

  const advanceTotal = (advances ?? []).reduce((s, a) => s + Number(a.amount), 0)

  return calculateSalary({
    employee: {
      id: employee.id,
      emp_code: employee.emp_code,
      name: employee.name,
      monthly_salary: Number(employee.monthly_salary),
    },
    records: attendance ?? [],
    settings: (settings ?? []).map(s => ({
      code: s.code,
      calc_type: s.calc_type,
      fixed_amount: Number(s.fixed_amount ?? 0),
      multiplier: Number(s.multiplier ?? 1),
    })),
    overrides: (overrides ?? []).map(o => ({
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
  })
}

export function salaryToDbRow(salary: SalaryCalculation) {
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
  }
}
