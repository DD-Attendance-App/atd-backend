import { getDb } from '../db/supabase.js'

export type AutomationJobType =
  | 'auto_mark'
  | 'reminders'
  | 'leave_accrual'
  | 'leave_carry_forward'
  | 'leave_expiry'

/** Company-scoped recovery after permanent failure (requires v27 reset_automation_job_retry). */
export async function resetAutomationJobRetry(input: {
  companyId: string
  jobType: AutomationJobType
  runKey: string
  reason?: string
}): Promise<{ ok: boolean }> {
  const { data, error } = await getDb().rpc('reset_automation_job_retry', {
    p_company: input.companyId,
    p_job_type: input.jobType,
    p_run_key: input.runKey,
    p_reason: input.reason ?? 'configuration_corrected',
  })
  if (error) {
    if (/PGRST202|Could not find the function|does not exist/i.test(error.message)) {
      throw new Error('Scheduler retry reset requires v27 migration (reset_automation_job_retry)')
    }
    throw new Error(error.message)
  }
  return { ok: data === true }
}