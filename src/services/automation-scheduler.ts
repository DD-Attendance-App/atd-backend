import { getDb } from '../db/supabase.js'
import { companyLocalClock, localDatesLookback } from '../lib/company-local-time.js'
import { autoMarkCalendarDay } from './auto-attendance.js'
import { loadCompanyAttendancePolicy } from './attendance-calendar.js'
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

async function completeJob(jobId: string, status: 'succeeded' | 'failed', result: Record<string, unknown>) {
  await getDb().rpc('complete_automation_job', {
    p_job_id: jobId,
    p_status: status,
    p_result: result,
  })
}

async function warehousesForCompany(companyId: string): Promise<Array<{ id: string }>> {
  const { data } = await getDb()
    .from('warehouses')
    .select('id')
    .eq('company_id', companyId)
    .eq('is_active', true)
  return data ?? []
}

async function runAutoMarkForCompany(companyId: string, localDate: string) {
  const policy = await loadCompanyAttendancePolicy(companyId)
  if (!policy.auto_mark_weekly_offs && !policy.auto_mark_holidays) {
    return { skipped_policy: true, results: [] as unknown[] }
  }
  const warehouses = await warehousesForCompany(companyId)
  const targets = warehouses.length ? warehouses.map(w => w.id) : [null]
  const results = []
  for (const warehouseId of targets) {
    results.push(await autoMarkCalendarDay({
      companyId,
      warehouseId,
      date: localDate,
    }))
  }
  return { skipped_policy: false, results }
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

  let companies: Array<Record<string, unknown>> | null = null
  {
    const full = await getDb()
      .from('companies')
      .select('id, timezone, status, attendance_reminder_enabled, attendance_reminder_hour, auto_mark_weekly_offs, auto_mark_holidays')
      .in('status', ['active', 'trial'])
    if (full.error && /column .* does not exist/i.test(full.error.message)) {
      const basic = await getDb().from('companies').select('id, timezone, status').in('status', ['active', 'trial'])
      if (basic.error) {
        summary.errors.push(basic.error.message)
        return summary
      }
      companies = basic.data
    } else if (full.error) {
      summary.errors.push(full.error.message)
      return summary
    } else {
      companies = full.data
    }
  }

  for (const company of companies ?? []) {
    summary.companies += 1
    const companyId = company.id as string
    const clock = companyLocalClock((company.timezone as string) || 'Asia/Kolkata', now)
    const policy = await loadCompanyAttendancePolicy(companyId)
    const datesToMark = localDatesLookback(clock.date, policy.auto_mark_lookback_days)

    for (const date of datesToMark) {
      // Past dates: wait until 01:00 local to avoid racing the previous calendar day.
      if (date !== clock.date && clock.hour < 1) continue
      try {
        const jobId = await claimJob(companyId, 'auto_mark', date)
        if (!jobId) {
          summary.skipped += 1
          continue
        }
        summary.claimed_auto_mark += 1
        try {
          const result = await runAutoMarkForCompany(companyId, date)
          await completeJob(jobId, 'succeeded', { date, ...result })
        } catch (e) {
          const msg = e instanceof Error ? e.message : 'auto_mark failed'
          await completeJob(jobId, 'failed', { date, error: msg })
          summary.errors.push(`${companyId} auto_mark ${date}: ${msg}`)
        }
      } catch (e) {
        summary.errors.push(`${companyId} auto_mark claim: ${e instanceof Error ? e.message : 'error'}`)
      }
    }

    const remindersEnabled = company.attendance_reminder_enabled !== false
    const reminderHour = Number(company.attendance_reminder_hour ?? 18)
    if (!remindersEnabled) {
      summary.skipped += 1
      continue
    }
    // Run once local calendar day at/after configured hour (recovers if instance was down).
    if (clock.hour < reminderHour) continue

    try {
      const jobId = await claimJob(companyId, 'reminders', clock.date)
      if (!jobId) {
        summary.skipped += 1
        continue
      }
      summary.claimed_reminders += 1
      try {
        const result = await runMissingAttendanceReminders(companyId)
        await completeJob(jobId, 'succeeded', { date: clock.date, ...result })
      } catch (e) {
        const msg = e instanceof Error ? e.message : 'reminders failed'
        await completeJob(jobId, 'failed', { date: clock.date, error: msg })
        summary.errors.push(`${companyId} reminders: ${msg}`)
      }
    } catch (e) {
      summary.errors.push(`${companyId} reminders claim: ${e instanceof Error ? e.message : 'error'}`)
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
