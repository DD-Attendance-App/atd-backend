import { getDb } from '../db/supabase.js'
import { isDateWithinEmployment } from '../lib/employee-eligibility.js'
import { loadWorkforcePolicy } from './workforce-policy.js'

/** Monthly accrual for all active employees (opt-in leave types only). */
export async function runLeaveAccrual(companyId: string, year: number, month: number) {
  const asOf = `${year}-${String(month).padStart(2, '0')}-01`
  const policy = await loadWorkforcePolicy(companyId, asOf)
  if (!policy.workforce_management_enabled || !policy.leave_balance_enabled) {
    return { skipped: true, posted: 0 }
  }

  const { data: types } = await getDb().from('leave_types')
    .select('id, accrual_days_per_month')
    .eq('company_id', companyId)
    .eq('is_active', true)
    .gt('accrual_days_per_month', 0)

  const { data: employees } = await getDb().from('employees')
    .select('id, joining_date, exit_date, last_working_day')
    .eq('company_id', companyId)
    .eq('is_active', true)

  let posted = 0
  for (const lt of types ?? []) {
    const delta = Number(lt.accrual_days_per_month ?? 0)
    if (delta <= 0) continue
    for (const emp of employees ?? []) {
      if (!isDateWithinEmployment(asOf, emp)) continue
      const { error } = await getDb().rpc('post_leave_ledger_v1', {
        p_company: companyId,
        p_employee: emp.id,
        p_leave_type: lt.id,
        p_effective: asOf,
        p_delta: delta,
        p_kind: 'accrual',
        p_request: null,
        p_note: `Accrual ${year}-${month}`,
        p_actor: null,
        p_idempotency_key: `manual-accrual:${year}-${month}:${emp.id}:${lt.id}`,
      })
      if (!error) posted += 1
    }
  }
  return { skipped: false, posted }
}