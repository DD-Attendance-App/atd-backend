import type { SalaryCalculation } from '../lib/salary-calculator.js'
import type { CompanyBranding } from '../lib/company-branding.js'

export type PayslipSnapshotV1 = {
  version: 1
  frozen_at: string
  is_official: boolean
  company: {
    name: string
    legal_name: string | null
    address: string | null
    phone: string | null
    email: string | null
    tax_id: string | null
    footer_note: string | null
  }
  employee: {
    id: string
    emp_code: string
    name: string
    joining_date: string | null
    exit_date: string | null
    last_working_day: string | null
    warehouse_label: string | null
  }
  period: { month: number; year: number }
  attendance: {
    total_working_days: number
    present_days: number
    absent_days: number
    half_days: number
    extra_days: number
    type_breakdown: { code: string; count: number; amount: number }[]
  }
  earnings: {
    base_salary: number
    overtime: number
    bonus_total: number
    extra_work: number
    gross: number
  }
  deductions: {
    absent: number
    half_day: number
    advances: number
    other: number
  }
  payment: {
    payable: number
    paid: number
    balance: number
    status: 'paid' | 'partial' | 'unpaid' | 'overpaid'
  }
  advances: { date: string | null; amount: number; description: string | null }[]
}

function paymentStatus(payable: number, paid: number): PayslipSnapshotV1['payment']['status'] {
  if (paid > payable + 0.01) return 'overpaid'
  if (paid >= payable - 0.01) return 'paid'
  if (paid > 0.01) return 'partial'
  return 'unpaid'
}

export function buildPayslipSnapshot(input: {
  salary: SalaryCalculation
  branding: CompanyBranding
  employeeMeta: {
    joining_date?: string | null
    exit_date?: string | null
    last_working_day?: string | null
    warehouse_label?: string | null
  }
  advances: { date?: string | null; amount: number; description?: string | null }[]
  isOfficial: boolean
  frozenAt?: string
}): PayslipSnapshotV1 {
  const s = input.salary
  return {
    version: 1,
    frozen_at: input.frozenAt ?? new Date().toISOString(),
    is_official: input.isOfficial,
    company: {
      name: input.branding.name,
      legal_name: input.branding.legal_name,
      address: input.branding.business_address,
      phone: input.branding.business_phone,
      email: input.branding.business_email,
      tax_id: input.branding.tax_id,
      footer_note: input.branding.payslip_footer_note,
    },
    employee: {
      id: s.employee.id,
      emp_code: s.employee.emp_code,
      name: s.employee.name,
      joining_date: input.employeeMeta.joining_date ?? null,
      exit_date: input.employeeMeta.exit_date ?? null,
      last_working_day: input.employeeMeta.last_working_day ?? null,
      warehouse_label: input.employeeMeta.warehouse_label ?? null,
    },
    period: { month: s.month, year: s.year },
    attendance: {
      total_working_days: s.totalWorkingDays,
      present_days: s.presentDays,
      absent_days: s.absentDays,
      half_days: s.halfDays,
      extra_days: s.extraDays,
      type_breakdown: (s.typeBreakdown ?? []).map(t => ({
        code: t.code,
        count: t.count,
        amount: t.amount,
      })),
    },
    earnings: {
      base_salary: s.employee.monthly_salary,
      overtime: s.otAmount,
      bonus_total: s.bonusTotal,
      extra_work: s.additionalWork,
      gross: s.grossEarning,
    },
    deductions: {
      absent: s.absentDeduction,
      half_day: s.halfdayDeduction,
      advances: s.advanceTotal,
      other: s.otherDeductions,
    },
    payment: {
      payable: s.payableAmount,
      paid: s.paidAmount,
      balance: s.balanceAmount,
      status: paymentStatus(s.payableAmount, s.paidAmount),
    },
    advances: input.advances.map(a => ({
      date: a.date ?? null,
      amount: Number(a.amount),
      description: a.description ?? null,
    })),
  }
}