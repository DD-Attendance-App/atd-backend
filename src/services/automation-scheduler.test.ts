import { beforeEach, describe, expect, it, vi } from 'vitest'
import { runSchedulerTick } from './automation-scheduler.js'

const db = vi.hoisted(() => ({ from: vi.fn(), rpc: vi.fn() }))
const autoMark = vi.hoisted(() => vi.fn())

vi.mock('../db/supabase.js', () => ({ getDb: () => db }))
vi.mock('./auto-attendance.js', () => ({ autoMarkCalendarDay: autoMark }))
vi.mock('./missing-attendance.js', () => ({ runMissingAttendanceReminders: vi.fn() }))
vi.mock('./work-hours.js', () => ({ recoverMissingCheckouts: vi.fn() }))
vi.mock('./workforce-leave-scheduler.js', () => ({ tickWorkforceLeaveJobs: vi.fn() }))

const co1 = '00000000-0000-4000-8000-000000000001'
const co2 = '00000000-0000-4000-8000-000000000002'
const site = '00000000-0000-4000-8000-000000000010'

const policy = {
  auto_mark_weekly_offs: true,
  auto_mark_holidays: false,
  attendance_reminder_enabled: false,
  attendance_reminder_hour: 18,
  missing_lookback_days: 1,
  auto_mark_lookback_days: 1,
  timezone: 'UTC',
}

beforeEach(() => {
  vi.clearAllMocks()
  autoMark.mockImplementation(async ({ companyId }: { companyId: string }) => {
    if (companyId === co1) {
      return {
        date: '2026-12-29', warehouse_id: site, status: 'WO', calendar_intent: 'WO',
        outcome: 'failed', eligible: 1, marked: 0, skipped_existing: 0, skipped_protected: 0,
        skipped_policy: 0, error: 'Active attendance code WO is required for auto-mark',
        failure_code: 'AUTO_MARK_MISSING_CODE',
      }
    }
    return {
      date: '2026-12-29', warehouse_id: site, status: 'WO', calendar_intent: 'WO',
      outcome: 'noop', eligible: 0, marked: 0, skipped_existing: 2, skipped_protected: 0,
      skipped_policy: 0,
    }
  })

  db.from.mockImplementation((table: string) => {
    if (table === 'companies') {
      const api = {
        select: () => api,
        eq: (_c: string, id: string) => ({
          maybeSingle: () => Promise.resolve({ data: { id, ...policy }, error: null }),
        }),
        in: () => Promise.resolve({ data: [{ id: co1 }, { id: co2 }], error: null }),
      }
      return api
    }
    if (table === 'warehouses') {
      return {
        select: () => ({
          eq: () => ({
            eq: () => Promise.resolve({ data: [{ id: site, timezone: 'UTC' }], error: null }),
          }),
        }),
      }
    }
    if (table === 'automation_job_runs') {
      return {
        select: () => ({
          eq: () => ({
            maybeSingle: () => Promise.resolve({ data: { result: { retry_count: 0 } }, error: null }),
          }),
        }),
      }
    }
    return { select: () => ({ eq: () => ({ maybeSingle: () => ({ data: policy, error: null }) }) }) }
  })

  let claims = 0
  db.rpc.mockImplementation(async (name, params) => {
    if (name === 'claim_automation_job') return { data: `job-${params.p_company}-${++claims}` }
    if (name === 'complete_automation_job') return { data: true }
    return { data: null }
  })
})

describe('runSchedulerTick auto_mark jobs', () => {
  it('isolates failures per company and stores structured failure payloads', async () => {
    const summary = await runSchedulerTick(new Date('2026-12-29T02:00:00Z'))
    expect(summary.companies).toBe(2)
    expect(summary.claimed_auto_mark).toBe(2)
    expect(summary.errors.some(e => e.includes(co1) && e.includes('AUTO_MARK_MISSING_CODE'))).toBe(true)
    expect(summary.errors.some(e => e.includes(co2))).toBe(false)

    const completes = db.rpc.mock.calls.filter(c => c[0] === 'complete_automation_job')
    const failed = completes.find(([, args]) => args.p_status === 'failed')
  expect(failed?.[1].p_result.failure_code).toBe('AUTO_MARK_MISSING_CODE')
    expect(failed?.[1].p_result.error).toMatch(/WO is required/)
    const ok = completes.find(([, args]) => args.p_status === 'succeeded' && args.p_company === undefined)
    expect(ok?.[1].p_result.outcome).toBe('noop')
  })
})