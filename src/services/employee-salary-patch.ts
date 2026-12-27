import { getDb } from '../db/supabase.js'
import { normalizeSalaryWorkingDays } from '../lib/salary-divisor.js'

/** Company-scoped monthly salary update used during atomic payroll save. */
export async function patchEmployeeMonthlySalary(
  companyId: string,
  employeeId: string,
  monthly_salary: number,
): Promise<void> {
  const { data: co } = await getDb()
    .from('companies')
    .select('salary_working_days')
    .eq('id', companyId)
    .maybeSingle()
  const divisor = normalizeSalaryWorkingDays(co?.salary_working_days)
  const per_day_rate = Math.round((monthly_salary / divisor) * 100) / 100
  const { error } = await getDb()
    .from('employees')
    .update({
      monthly_salary,
      per_day_rate,
      updated_at: new Date().toISOString(),
    })
    .eq('id', employeeId)
    .eq('company_id', companyId)
  if (error) throw new Error(error.message)
}