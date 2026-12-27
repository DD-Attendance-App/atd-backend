import { getDb } from '../db/supabase.js'

export type WorkforcePolicy = {
  workforce_management_enabled: boolean
  effective_from: string | null
  shift_scheduling_enabled: boolean
  work_hours_from_checkin_enabled: boolean
  late_early_detection_enabled: boolean
  leave_balance_enabled: boolean
  overtime_workflow_enabled: boolean
  default_late_grace_minutes: number
  default_early_grace_minutes: number
  missing_checkout_policy: 'none' | 'auto_close_shift_end' | 'flag_admin'
  overtime_payroll_mode: 'legacy_status' | 'hours_on_record' | 'hours_bonus'
  overtime_hourly_rate: number | null
  overtime_requires_approval: boolean
  auto_deduct_leave_on_approval: boolean
}

const OFF: WorkforcePolicy = {
  workforce_management_enabled: false,
  effective_from: null,
  shift_scheduling_enabled: false,
  work_hours_from_checkin_enabled: false,
  late_early_detection_enabled: false,
  leave_balance_enabled: false,
  overtime_workflow_enabled: false,
  default_late_grace_minutes: 10,
  default_early_grace_minutes: 10,
  missing_checkout_policy: 'flag_admin',
  overtime_payroll_mode: 'legacy_status',
  overtime_hourly_rate: null,
  overtime_requires_approval: true,
  auto_deduct_leave_on_approval: true,
}

export async function loadWorkforcePolicy(companyId: string, asOfDate: string): Promise<WorkforcePolicy> {
  const { data: company, error: ce } = await getDb()
    .from('companies')
    .select('workforce_management_enabled')
    .eq('id', companyId)
    .maybeSingle()
  if (ce?.message?.match(/column .* does not exist/i)) return { ...OFF }
  if (!company?.workforce_management_enabled) return { ...OFF }

  const { data: row, error } = await getDb()
    .from('workforce_policy_versions')
    .select('*')
    .eq('company_id', companyId)
    .lte('effective_from', asOfDate)
    .or(`effective_to.is.null,effective_to.gte.${asOfDate}`)
    .order('effective_from', { ascending: false })
    .limit(1)
    .maybeSingle()

  if (error?.message?.match(/does not exist|schema cache/i)) {
    return { ...OFF, workforce_management_enabled: true }
  }
  if (!row) {
    return { ...OFF, workforce_management_enabled: true }
  }

  return {
    workforce_management_enabled: true,
    effective_from: row.effective_from as string,
    shift_scheduling_enabled: Boolean(row.shift_scheduling_enabled),
    work_hours_from_checkin_enabled: Boolean(row.work_hours_from_checkin_enabled),
    late_early_detection_enabled: Boolean(row.late_early_detection_enabled),
    leave_balance_enabled: Boolean(row.leave_balance_enabled),
    overtime_workflow_enabled: Boolean(row.overtime_workflow_enabled),
    default_late_grace_minutes: Number(row.default_late_grace_minutes ?? 10),
    default_early_grace_minutes: Number(row.default_early_grace_minutes ?? 10),
    missing_checkout_policy: (row.missing_checkout_policy as WorkforcePolicy['missing_checkout_policy']) ?? 'flag_admin',
    overtime_payroll_mode: (row.overtime_payroll_mode as WorkforcePolicy['overtime_payroll_mode']) ?? 'legacy_status',
    overtime_hourly_rate: row.overtime_hourly_rate != null ? Number(row.overtime_hourly_rate) : null,
    overtime_requires_approval: row.overtime_requires_approval !== false,
    auto_deduct_leave_on_approval: row.auto_deduct_leave_on_approval !== false,
  }
}