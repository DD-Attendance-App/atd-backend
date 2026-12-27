/** Last calendar day the employee is eligible for attendance/payroll accrual. */
export function employeeEligibilityEnd(row: {
  exit_date?: string | null
  last_working_day?: string | null
}): string | null {
  const lwd = row.last_working_day?.trim()
  const exit = row.exit_date?.trim()
  if (lwd) return lwd
  if (exit) return exit
  return null
}

export function isDateWithinEmployment(
  isoDate: string,
  row: { joining_date?: string | null; exit_date?: string | null; last_working_day?: string | null },
): boolean {
  if (row.joining_date && isoDate < row.joining_date) return false
  const end = employeeEligibilityEnd(row)
  if (end && isoDate > end) return false
  return true
}