export const DEFAULT_SALARY_WORKING_DAYS = 26

/** @deprecated use DEFAULT_SALARY_WORKING_DAYS */
export const WORKING_DAYS = DEFAULT_SALARY_WORKING_DAYS

export function normalizeSalaryWorkingDays(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(n)) return DEFAULT_SALARY_WORKING_DAYS
  const rounded = Math.round(n)
  if (rounded < 1 || rounded > 31) return DEFAULT_SALARY_WORKING_DAYS
  return rounded
}