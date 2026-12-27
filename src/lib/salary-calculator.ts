import { DEFAULT_SALARY_WORKING_DAYS } from './salary-divisor.js'

export { DEFAULT_SALARY_WORKING_DAYS, WORKING_DAYS } from './salary-divisor.js'

export interface SalaryEmployee {
  id: string
  emp_code: string
  name: string
  monthly_salary: number
}

export interface AttendanceTypeSetting {
  code: string
  calc_type: string
  fixed_amount: number
  multiplier: number
}

export interface EmployeeOverride {
  type_code: string
  override_amount: number | null
  override_multiplier: number | null
}

export interface SalaryCalculation {
  employee: SalaryEmployee
  month: number
  year: number
  totalWorkingDays: number
  perDay: number
  presentDays: number
  absentDays: number
  halfDays: number
  extraDays: number
  typeBreakdown: { code: string; count: number; amount: number; dayAmount?: number }[]
  absentDeduction: number
  halfdayDeduction: number
  bonusTotal: number
  otAmount: number
  grossEarning: number
  additionalWork: number
  advanceTotal: number
  otherDeductions: number
  payableAmount: number
  paidAmount: number
  balanceAmount: number
  overpaidAmount: number
  isFinalized: boolean
  savedAt: string | null
  /** Fingerprint of month attendance rows — detects edits after payroll preview (Phase 2B). */
  attendanceFingerprint?: string
  payrollPreviewFingerprint?: string
}

export type PayrollOtIntegration = {
  mode: 'legacy_status' | 'hours_on_record' | 'hours_bonus'
  hourlyRate: number
  /** ISO dates with hour-based OT — status ot_fixed must not also pay on these days. */
  hourOtDates: Set<string>
  /** Approved hours from overtime_entries when mode is hours_bonus. */
  approvedOtHours?: number
}

export type CalculateSalaryInput = {
  employee: SalaryEmployee
  records: { status: string; date?: string; ot_hours?: number | null }[]
  settings: AttendanceTypeSetting[]
  payrollOt?: PayrollOtIntegration
  overrides?: EmployeeOverride[]
  includeDayAmounts?: boolean
  advanceTotal?: number
  otherDeductions?: number
  additionalWork?: number
  paidAmount?: number
  month?: number
  year?: number
  workingDays?: number
  isFinalized?: boolean
  savedAt?: string | null
}

/**
 * Canonical salary calc.
 * payable = gross + additionalWork − advances − otherDeductions
 */
export function calculateSalary(input: CalculateSalaryInput): SalaryCalculation {
  const {
    employee,
    records,
    settings,
    overrides = [],
    advanceTotal = 0,
    otherDeductions = 0,
    additionalWork = 0,
    paidAmount = 0,
    month = 0,
    year = 0,
    workingDays = DEFAULT_SALARY_WORKING_DAYS,
    isFinalized = false,
    savedAt = null,
  } = input

  const divisor = workingDays > 0 ? workingDays : DEFAULT_SALARY_WORKING_DAYS
  const perDay = employee.monthly_salary / divisor

  function getEffectiveAmount(code: string, setting: AttendanceTypeSetting): number {
    const ov = overrides.find(o => o.type_code === code)
    if (ov?.override_amount != null) return ov.override_amount
    return setting.fixed_amount
  }

  function getEffectiveMultiplier(code: string, setting: AttendanceTypeSetting): number {
    const ov = overrides.find(o => o.type_code === code)
    if (ov?.override_multiplier != null) return ov.override_multiplier
    return setting.multiplier
  }

  const countMap: Record<string, number> = {}
  const payrollOt = input.payrollOt
  for (const r of records) {
    const setting = settings.find(s => s.code === r.status)
    if (payrollOt && payrollOt.mode !== 'legacy_status' && setting && r.date
      && payrollOt.hourOtDates.has(r.date)
      && (setting.calc_type === 'ot_fixed' || setting.calc_type === 'per_day_multiply')) {
      countMap.P = (countMap.P ?? 0) + 1
      continue
    }
    countMap[r.status] = (countMap[r.status] ?? 0) + 1
  }

  let presentDays = 0
  let absentDays = 0
  let halfDays = 0
  let absentDeduction = 0
  let halfdayDeduction = 0
  let bonusTotal = 0
  const typeBreakdown: SalaryCalculation['typeBreakdown'] = []

  for (const [code, count] of Object.entries(countMap)) {
    const setting = settings.find(s => s.code === code)
    if (!setting) continue

    let amount = 0
    // The export uses a full day's pay for worked days, while payroll adds only the bonus.
    let dayAmount = 0

    switch (setting.calc_type) {
      case 'present':
        presentDays += count
        dayAmount = perDay
        break
      case 'absent':
        absentDays += count
        absentDeduction += count * perDay
        dayAmount = -perDay
        amount = -(count * perDay)
        break
      case 'half':
        halfDays += count
        halfdayDeduction += count * (perDay / 2)
        dayAmount = -(perDay / 2)
        amount = -(count * (perDay / 2))
        break
      case 'ot_fixed': {
        const rate = getEffectiveAmount(code, setting)
        dayAmount = perDay + rate
        const bonus = count * rate
        bonusTotal += bonus
        presentDays += count
        amount = bonus
        break
      }
      case 'per_day_multiply': {
        const mult = getEffectiveMultiplier(code, setting)
        dayAmount = perDay * mult
        const bonus = count * (mult - 1) * perDay
        bonusTotal += bonus
        presentDays += count
        amount = bonus
        break
      }
      case 'no_effect':
      default:
        break
    }

    if (count > 0) {
      typeBreakdown.push({ code, count, amount, ...(input.includeDayAmounts ? { dayAmount } : {}) })
    }
  }

  const extraDays = typeBreakdown
    .filter(t => t.amount > 0)
    .reduce((s, t) => s + t.count, 0)

  let hourOtBonus = 0
  if (payrollOt && payrollOt.mode !== 'legacy_status' && payrollOt.hourlyRate > 0) {
    if (payrollOt.mode === 'hours_bonus' && payrollOt.approvedOtHours != null) {
      hourOtBonus = payrollOt.approvedOtHours * payrollOt.hourlyRate
    } else if (payrollOt.mode === 'hours_on_record') {
      const hrs = records.reduce((s, r) => s + (r.date && payrollOt.hourOtDates.has(r.date) ? Number(r.ot_hours ?? 0) : 0), 0)
      hourOtBonus = hrs * payrollOt.hourlyRate
    }
    if (hourOtBonus > 0) {
      bonusTotal += hourOtBonus
      typeBreakdown.push({ code: 'WF_OT_HRS', count: 1, amount: hourOtBonus })
    }
  }

  const grossEarning = Math.max(
    0,
    employee.monthly_salary - absentDeduction - halfdayDeduction + bonusTotal,
  )

  const addWork = Math.max(0, additionalWork)
  const payableAmount = Math.max(
    0,
    grossEarning + addWork - advanceTotal - otherDeductions,
  )
  const diff = payableAmount - paidAmount
  const balanceAmount = Math.max(0, diff)
  const overpaidAmount = Math.max(0, -diff)

  return {
    employee,
    month,
    year,
    totalWorkingDays: divisor,
    perDay,
    presentDays,
    absentDays,
    halfDays,
    extraDays,
    typeBreakdown,
    absentDeduction,
    halfdayDeduction,
    bonusTotal,
    otAmount: bonusTotal,
    grossEarning,
    additionalWork: addWork,
    advanceTotal,
    otherDeductions,
    payableAmount,
    paidAmount,
    balanceAmount,
    overpaidAmount,
    isFinalized,
    savedAt,
  }
}
