import { getDb } from '../db/supabase.js'
import {
  buildAutomationJobFailure,
  isAutomationFailureRetryable,
  sanitizeJobPayload,
} from '../lib/automation-job-retry.js'
import { companyLocalClock, localDatesLookback } from '../lib/company-local-time.js'
import { autoMarkCalendarDay, type AutoMarkResult } from './auto-attendance.js'
import { readAttendancePolicy } from './attendance-calendar.js'
import { runMissingAttendanceReminders } from './missing-attendance.js'

export type SchedulerTickSummary = {
  at: string
  companies: number
  claimed_auto_mark: number
  claimed_reminders: number
  skipped: number
  errors: string[]
}

async function claimJob(companyId: string, jobType: 'auto_mark' | 'reminders', runKey: string): Promise<string | null> {
  const { data, error } = await getDb().rpc('claim_automation_job', {
    p_company: companyId,
    p_job_type: jobType,
    p_run_key: runKey,
  })
  if (error) {
    if (/PGRST202|Could not find the function|does not exist/i.test(error.message)) {
      throw new Error('Scheduler requires v11 migration (claim_automation_job)')
    }
    throw new Error(error.message)
  }
  return typeof data === 'string' ? data : null
}

async function loadPriorJobResult(jobId: string): Promise<Record<string, unknown> | null> {
  try {
    const { data, error } = await getDb()
      .from('automation_job_runs')
      .select('result')
      .eq('id', jobId)
      .maybeSingle()
    if (error || !data?.result || typeof data.result !== 'object') return null
    return data.result as Record<string, unknown>
  } catch {
    return null
  }
}

async function completeJob(jobId: string, status: 'succeeded' | 'failed', result: Record<string, unknown>) {
  const payload = sanitizeJobPayload(result) as Record<string, unknown>
  const { data, error } = await getDb().rpc('complete_automation_job', {
    p_job_id: jobId,
    p_status: status,
    p_result: payload,
  })
  if (error || data !== true) throw new Error('Job completion could not be verified')
}

function autoMarkJobFailed(result: AutoMarkResult): boolean {
  return Boolean(result.error) || result.outcome === 'failed'
}

async function completeAutoMarkJob(
  jobId: string,
  companyId: string,
  runKey: string,
  result: AutoMarkResult,
  prior: Record<string, unknown> | null,
) {
  if (!autoMarkJobFailed(result)) {
    await completeJob(jobId, 'succeeded', {
      ...result,
      job_type: 'auto_mark',
      run_key: runKey,
      failure_class: null,
      next_retry_at: null,
    })
    return
  }
  const failureCode = result.failure_code ?? 'AUTO_MARK_EXECUTION'
  const retryable = isAutomationFailureRetryable(failureCode, result.error)
  await completeJob(jobId, 'failed', buildAutomationJobFailure(prior, {
    error: result.error ?? 'Auto-mark failed',
    failure_code: failureCode,
    job_type: 'auto_mark',
    run_key: runKey,
    company_id: companyId,
    retryable,
    detail: {
      date: result.date,
      warehouse_id: result.warehouse_id,
      calendar_intent: result.calendar_intent,
      outcome: result.outcome,
      eligible: result.eligible,
      marked: result.marked,
      skipped_existing: result.skipped_existing,
      skipped_protected: result.skipped_protected,
    },
  }))
}

async function runJob(
  summary: SchedulerTickSummary,
  companyId: string,
  type: 'auto_mark' | 'reminders',
  key: string,
  run: (prior: Record<string, unknown> | null) => Promise<Record<string, unknown>>,
) {
  try {
    const jobId = await claimJob(companyId, type, key)
    if (!jobId) {
      summary.skipped++
      return
    }
    const prior = await loadPriorJobResult(jobId)
    if (type === 'auto_mark') summary.claimed_auto_mark++
    else summary.claimed_reminders++
    try {
      const result = await run(prior)
      const failedPush = Number((result.push as { failed?: number } | undefined)?.failed ?? 0)
      if (type === 'reminders' && failedPush > 0) {
        await completeJob(jobId, 'failed', buildAutomationJobFailure(prior, {
          error: 'Push delivery failed',
          failure_code: 'REMINDERS_PUSH_FAILED',
          job_type: 'reminders',
          run_key: key,
          company_id: companyId,
          detail: result,
        }))
        summary.errors.push(`${companyId} ${type} ${key} push delivery failed`)
        return
      }
      if (type === 'auto_mark') {
        await completeAutoMarkJob(jobId, companyId, key, result as AutoMarkResult, prior)
        if (autoMarkJobFailed(result as AutoMarkResult)) {
          const code = (result as AutoMarkResult).failure_code ?? 'AUTO_MARK_EXECUTION'
          summary.errors.push(`${companyId} auto_mark ${key} ${code}`)
        }
        return
      }
      await completeJob(jobId, 'succeeded', { ...result, job_type: type, run_key: key })
    } catch (e) {
      const message = e instanceof Error ? e.message : 'Execution or confirmation failed'
      await completeJob(jobId, 'failed', buildAutomationJobFailure(prior, {
        error: message,
        failure_code: type === 'auto_mark' ? 'AUTO_MARK_EXCEPTION' : 'JOB_EXCEPTION',
        job_type: type,
        run_key: key,
        company_id: companyId,
      }))
      summary.errors.push(`${companyId} ${type} ${key} ${message}`)
    }
  } catch {
    summary.errors.push(`${companyId} ${type} ${key} claim or completion failed`)
  }
}

async function warehousesForCompany(companyId: string): Promise<Array<{ id: string; timezone?: string | null }>> {
  const { data, error } = await getDb()
    .from('warehouses')
    .select('id, timezone')
    .eq('company_id', companyId)
    .eq('is_active', true)
  if (error || !data) throw new Error('Site list unavailable')
  return data
}

/**
 * Single scheduler tick: claim per-company jobs for local calendar dates,
 * recover missed auto-mark within company lookback window, run reminders at/after configured hour.
 * Safe under multi-instance: UNIQUE claim + stale running recovery (30m).
 */
export async function runSchedulerTick(now: Date = new Date()): Promise<SchedulerTickSummary> {
  const summary: SchedulerTickSummary = {
    at: now.toISOString(),
    companies: 0,
    claimed_auto_mark: 0,
    claimed_reminders: 0,
    skipped: 0,
    errors: [],
  }

  const { data: companies, error } = await getDb().from('companies')
    .select('id').in('status', ['active', 'trial'])
  if (error || !companies) {
    summary.errors.push('Could not verify eligible companies')
    return summary
  }

  for (const company of companies ?? []) {
    summary.companies += 1
    const companyId = company.id as string
    const policy = await readAttendancePolicy(companyId).catch(() => null)
    if (!policy) {
      summary.errors.push(`${companyId} policy unavailable`)
      continue
    }
    const clock = companyLocalClock(policy.timezone, now)
    const sites = await warehousesForCompany(companyId).catch(() => null)
    if (!sites) {
      summary.errors.push(`${companyId} sites unavailable`)
      continue
    }
    const targets = sites.length ? sites : [{ id: null, timezone: null }]
    if (policy.auto_mark_weekly_offs || policy.auto_mark_holidays) {
      for (const site of targets) {
        const local = companyLocalClock(site.timezone || policy.timezone, now)
        for (const date of localDatesLookback(local.date, policy.auto_mark_lookback_days)) {
          if (date !== local.date && local.hour < 1) continue
          const runKey = `${date}:${site.id ?? 'company'}`
          await runJob(summary, companyId, 'auto_mark', runKey, async () =>
            ({ ...await autoMarkCalendarDay({ companyId, warehouseId: site.id, date }) }))
        }
      }
    }
    if (policy.attendance_reminder_enabled && clock.hour >= policy.attendance_reminder_hour) {
      await runJob(summary, companyId, 'reminders', clock.date, async () =>
        ({ date: clock.date, ...await runMissingAttendanceReminders(companyId, undefined, clock.date) }))
    }

    try {
      const { recoverMissingCheckouts } = await import('./work-hours.js')
      await recoverMissingCheckouts(companyId, clock.date)
    } catch {
      // v12 not migrated — skip
    }

    try {
      const { tickWorkforceLeaveJobs } = await import('./workforce-leave-scheduler.js')
      const [, month, day] = clock.date.split('-').map(Number)
      await tickWorkforceLeaveJobs(companyId, {
        year: Number(clock.date.slice(0, 4)),
        month,
        day,
        date: clock.date,
      })
    } catch {
      // v12b scheduler jobs optional
    }
  }

  return summary
}