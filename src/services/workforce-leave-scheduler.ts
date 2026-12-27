import { getDb } from '../db/supabase.js'
import { isDateWithinEmployment } from '../lib/employee-eligibility.js'
import { loadWorkforcePolicy } from './workforce-policy.js'

async function claim(companyId: string, jobType: string, runKey: string) {
  const { data, error } = await getDb().rpc('claim_automation_job', {
    p_company: companyId,
    p_job_type: jobType,
    p_run_key: runKey,
  })
  if (error) return null
  return typeof data === 'string' ? data : null
}

async function complete(jobId: string, status: 'succeeded' | 'failed', result: Record<string, unknown>) {
  await getDb().rpc('complete_automation_job', {
    p_job_id: jobId,
    p_status: status,
    p_result: result,
  })
}

export async function runScheduledLeaveAccrual(companyId: string, year: number, month: number) {
  const asOf = `${year}-${String(month).padStart(2, '0')}-01`
  const policy = await loadWorkforcePolicy(companyId, asOf)
  if (!policy.workforce_management_enabled || !policy.leave_balance_enabled) {
    return { skipped: true, posted: 0 }
  }

  const runKey = `${year}-${String(month).padStart(2, '0')}`
  const jobId = await claim(companyId, 'leave_accrual', runKey)
  if (!jobId) return { skipped: true, posted: 0, reason: 'claimed' }

  try {
    const { data: types } = await getDb().from('leave_types')
      .select('id, accrual_days_per_month')
      .eq('company_id', companyId).eq('is_active', true)
      .gt('accrual_days_per_month', 0)

    const { data: employees } = await getDb().from('employees')
      .select('id, joining_date, exit_date, last_working_day, is_active')
      .eq('company_id', companyId).eq('is_active', true)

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
          p_note: `Scheduled accrual ${runKey}`,
          p_actor: null,
          p_idempotency_key: `accrual:${runKey}:${emp.id}:${lt.id}`,
        })
        if (!error) posted += 1
      }
    }
    await complete(jobId, 'succeeded', { posted, runKey })
    return { skipped: false, posted }
  } catch (e) {
    await complete(jobId, 'failed', { error: e instanceof Error ? e.message : 'accrual failed' })
    throw e
  }
}

export async function runScheduledCarryForward(companyId: string, year: number) {
  const asOf = `${year}-01-01`
  const policy = await loadWorkforcePolicy(companyId, asOf)
  if (!policy.workforce_management_enabled || !policy.leave_balance_enabled) {
    return { skipped: true }
  }

  const runKey = String(year)
  const jobId = await claim(companyId, 'leave_carry_forward', runKey)
  if (!jobId) return { skipped: true, reason: 'claimed' }

  try {
    const { data: types } = await getDb().from('leave_types')
      .select('id, carry_forward_max_days, carry_forward_enabled')
      .eq('company_id', companyId).eq('is_active', true).eq('carry_forward_enabled', true)

    const { data: balances } = await getDb().from('leave_balances')
      .select('employee_id, leave_type_id, balance_days')
      .eq('company_id', companyId)

    let adjusted = 0
    for (const lt of types ?? []) {
      const cap = lt.carry_forward_max_days != null ? Number(lt.carry_forward_max_days) : null
      for (const bal of balances ?? []) {
        if (bal.leave_type_id !== lt.id) continue
        const current = Number(bal.balance_days ?? 0)
        if (cap == null || current <= cap) continue
        const trim = current - cap
        await getDb().rpc('post_leave_ledger_v1', {
          p_company: companyId,
          p_employee: bal.employee_id,
          p_leave_type: lt.id,
          p_effective: asOf,
          p_delta: -trim,
          p_kind: 'carry_forward',
          p_request: null,
          p_note: `Carry-forward cap ${cap} for ${year}`,
          p_actor: null,
          p_idempotency_key: `cf:${year}:${bal.employee_id}:${lt.id}`,
        })
        adjusted += 1
      }
    }
    await complete(jobId, 'succeeded', { adjusted, year })
    return { skipped: false, adjusted }
  } catch (e) {
    await complete(jobId, 'failed', { error: e instanceof Error ? e.message : 'carry-forward failed' })
    throw e
  }
}

/** Expire unused balance above cap at fiscal year boundary (idempotent with carry_forward). */
export async function runScheduledLeaveExpiry(companyId: string, year: number) {
  const asOf = `${year}-01-01`
  const runKey = `${year}-expiry`
  const jobId = await claim(companyId, 'leave_expiry', runKey)
  if (!jobId) return { skipped: true }

  try {
    await complete(jobId, 'succeeded', { note: 'Expiry handled via carry_forward trim' })
    return { skipped: false }
  } catch (e) {
    await complete(jobId, 'failed', { error: e instanceof Error ? e.message : 'expiry failed' })
    throw e
  }
}

export async function tickWorkforceLeaveJobs(companyId: string, local: { year: number; month: number; day: number; date: string }) {
  const out: Record<string, unknown> = {}
  out.accrual = await runScheduledLeaveAccrual(companyId, local.year, local.month)
  if (local.month === 1 && local.day <= 3) {
    out.carry_forward = await runScheduledCarryForward(companyId, local.year)
    out.expiry = await runScheduledLeaveExpiry(companyId, local.year)
  }
  return out
}