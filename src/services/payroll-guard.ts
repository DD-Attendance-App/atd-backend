import { getDb } from '../db/supabase.js'

export type PayrollMonthRow = {
  is_finalized: boolean
  updated_at: string | null
  paid_amount?: number | null
}

export async function loadPayrollMonthRow(
  companyId: string,
  employeeId: string,
  month: number,
  year: number,
): Promise<PayrollMonthRow | null> {
  const { data, error } = await getDb()
    .from('monthly_salary')
    .select('is_finalized, updated_at, paid_amount')
    .eq('company_id', companyId)
    .eq('employee_id', employeeId)
    .eq('month', month)
    .eq('year', year)
    .maybeSingle()
  if (error) return null
  if (!data) return null
  return {
    is_finalized: !!data.is_finalized,
    updated_at: (data.updated_at as string | null) ?? null,
    paid_amount: data.paid_amount == null ? null : Number(data.paid_amount),
  }
}

export function payrollSaveStale(
  existing: PayrollMonthRow | null,
  expectedSavedAt?: string | null,
): boolean {
  if (!existing?.updated_at || expectedSavedAt == null || expectedSavedAt === '') return false
  return existing.updated_at !== expectedSavedAt
}

export function payrollAttendanceStale(
  currentFingerprint: string,
  expectedFingerprint?: string | null,
): boolean {
  if (!expectedFingerprint) return false
  return currentFingerprint !== expectedFingerprint
}

export function payrollPreviewStale(
  current: string,
  expected?: string | null,
): boolean {
  if (!expected) return false
  return current !== expected
}

export function payrollEmployeeSalaryStale(
  current: number,
  expected?: number | null,
): boolean {
  if (expected == null || Number.isNaN(expected)) return false
  return Math.abs(current - expected) > 0.001
}