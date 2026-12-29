/** Employees remain able to sign in through last working day after archive. */
export function employeePortalOpen(emp: {
  is_active?: boolean | null
  last_working_day?: string | null
  exit_date?: string | null
} | null | undefined, today = new Date().toISOString().slice(0, 10)): boolean {
  if (!emp) return false
  if (emp.is_active) return true
  const lwd = emp.last_working_day ?? emp.exit_date ?? null
  return lwd != null && today <= lwd
}
