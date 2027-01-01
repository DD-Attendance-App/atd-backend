import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { employeeAttendanceState, employeeCheckIn, employeeCheckOut, employeeSelfMark } from './self-attendance.js'
import { runSchedulerTick } from './automation-scheduler.js'
import { runMissingAttendanceReminders } from './missing-attendance.js'
import { sendFcmV1 } from '../lib/push-fcm.js'

const db = vi.hoisted(() => ({ from: vi.fn(), rpc: vi.fn() }))
vi.mock('../db/supabase.js', () => ({ getDb: () => db }))
vi.mock('../lib/push-fcm.js', () => ({ sendFcmV1: vi.fn() }))
vi.mock('./work-hours.js', () => ({ resolveEmployeeShift: vi.fn(), finalizeCheckOutMetrics: vi.fn(), recoverMissingCheckouts: vi.fn() }))
vi.mock('./workforce-policy.js', () => ({ loadWorkforcePolicy: async () => ({ workforce_management_enabled: false }) }))
vi.mock('./workforce-leave-scheduler.js', () => ({ tickWorkforceLeaveJobs: vi.fn() }))

const scope = { companyId: 'co', employeeId: 'emp', warehouseId: 'site' }
const today = '2026-12-29'
const policy = {
  self_attendance_enabled: true, self_attendance_require_approval: true, check_in_enabled: false,
  timezone: 'Asia/Kolkata', attendance_reminder_hour: 18, missing_lookback_days: 1, auto_mark_lookback_days: 1,
  auto_mark_weekly_offs: false, auto_mark_holidays: false,
}
const employee = { id: 'emp', warehouse_id: 'site', is_active: true, joining_date: '2025-01-01' }
type Row = Record<string, unknown>
let rows: Record<string, Row[]>
let failure: string
let claims: Set<string>

afterEach(() => vi.useRealTimers())

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-29T04:00:00Z'))
  vi.clearAllMocks()
  failure = ''
  claims = new Set()
  rows = {
    companies: [{ ...policy, id: 'co' }], warehouses: [{ id: 'site', timezone: 'Asia/Kolkata' }],
    employees: [employee], company_holidays: [], warehouse_weekly_offs: [],
    attendance_records: [], attendance_check_ins: [], attendance_requests: [], monthly_salary: [],
    attendance_settings: [{ code: 'P' }], company_members: [{ user_id: 'admin' }, { user_id: 'other' }],
    warehouse_members: [{ user_id: 'admin' }], app_notifications: [], push_devices: [{ token: 'fixture' }],
    notification_deliveries: [],
  }
  db.from.mockImplementation((table: string) => {
    if (table === 'automation_job_runs') {
      return {
        select: () => ({
          eq: () => ({
            maybeSingle: () => Promise.resolve({ data: null, error: null }),
          }),
        }),
      }
    }
    let selected = rows[table]
    const query = {
      select: () => query, eq: () => query, in: () => query, match: () => query,
      is: () => query, order: () => query, lte: () => query, gte: () => query, or: () => query,
      insert: (row: Row | Row[]) => {
        selected = [row].flat().map(value => ({ id: 'new', ...value }))
        rows[table].push(...selected)
        return query
      },
      upsert: (row: Row | Row[]) => {
        selected = [row].flat().filter(value => !rows[table].some(old => old.reminder_key === value.reminder_key))
        rows[table].push(...selected)
        return query
      },
      update: (patch: Row) => { selected = selected.map(row => Object.assign(row, patch)); return query },
      single: () => ({ data: selected[0] ?? null, error: null }),
      maybeSingle: () => ({ data: selected[0] ?? null, error: null }),
      then: (done: (value: unknown) => void) => done({ data: selected, error: table === failure ? { message: 'failed' } : null }),
    }
    return query
  })
  db.rpc.mockImplementation(async (name, params) => {
    if (name === 'claim_automation_job') {
      const key = params.p_job_type + params.p_run_key
      if (claims.has(key)) return { data: null }
      claims.add(key)
      return { data: key }
    }
    if (name === 'complete_automation_job') return { data: true }
    return { data: [{ employee_id: 'emp', status: 'P', revision: 'revision' }] }
  })
  vi.mocked(sendFcmV1).mockResolvedValue({ sent: 1, failed: 0, skipped: false, invalidTokens: [], outcomes: [{ token: 'tok', ok: true, invalid: false }] })
})

describe('Employee and automation flow with isolated data', () => {
  it('returns the real mark and blocks duplicate, off-day, disabled and protected writes', async () => {
    rows.attendance_records = [{ status: 'WO' }]
    expect((await employeeAttendanceState(scope)).today_status).toBe('WO')
    expect((await employeeSelfMark(scope)).ok).toBe(false)
    rows.attendance_records = []
    rows.warehouse_weekly_offs = [{ weekday: 2, warehouse_id: 'site', is_active: true }]
    expect((await employeeSelfMark(scope)).ok).toBe(false)
    rows.warehouse_weekly_offs = []
    rows.companies[0].self_attendance_enabled = false
    expect((await employeeSelfMark(scope)).ok).toBe(false)
    rows.companies[0].self_attendance_enabled = true
    rows.monthly_salary = [{ id: 'locked' }]
    expect((await employeeSelfMark(scope)).ok).toBe(false)
    rows.monthly_salary = []
    rows.attendance_requests = [{ status: 'approved', request_type: 'leave' }]
    expect((await employeeSelfMark(scope)).ok).toBe(false)
    expect(db.rpc).not.toHaveBeenCalled()
  })

  it('submits one pending request, then allows direct marks only with a verified receipt', async () => {
    expect(await employeeSelfMark(scope)).toMatchObject({ ok: true, mode: 'request' })
    expect(await employeeSelfMark(scope)).toMatchObject({ ok: false, status: 409 })
    expect(rows.attendance_requests).toHaveLength(1)
    rows.attendance_requests = []
    rows.companies[0].self_attendance_require_approval = false
    expect(await employeeSelfMark(scope)).toMatchObject({ ok: true, mode: 'direct' })
    expect(db.rpc).toHaveBeenCalledWith('save_attendance_day_v1', expect.objectContaining({
      p_company: 'co', p_warehouses: ['site'], p_changes: [expect.objectContaining({ expected: null, employee_id: 'emp' })],
    }))
    db.rpc.mockResolvedValueOnce({ data: [] })
    expect((await employeeSelfMark(scope)).ok).toBe(false)
  })

  it('inserts one punch and closes it once', async () => {
    rows.companies[0].check_in_enabled = true
    expect((await employeeSelfMark(scope)).ok).toBe(false)
    expect(await employeeCheckIn(scope)).toMatchObject({ ok: true, self_mark: { ok: true } })
    expect((await employeeCheckIn(scope)).ok).toBe(false)
    expect((await employeeCheckOut(scope)).ok).toBe(true)
    expect((await employeeCheckOut(scope)).ok).toBe(false)
    expect(rows.attendance_check_ins).toHaveLength(1)
  })

  it('deduplicates daily reminders, excludes unassigned admins and counts provider failures separately', async () => {
    vi.mocked(sendFcmV1).mockResolvedValueOnce({ sent: 0, failed: 1, skipped: false, invalidTokens: [], outcomes: [{ token: 'tok', ok: false, invalid: false }] })
    const first = await runMissingAttendanceReminders('co', ['site'], today)
    expect(first).toEqual({ notifications: 2, missing_count: 1, push: { sent: 1, failed: 1, skipped: 0 } })
    expect(rows.app_notifications.map(row => row.user_id)).toEqual(['admin', null])
    expect((await runMissingAttendanceReminders('co', ['site'], today)).notifications).toBe(0)
    expect(sendFcmV1.mock.calls.length).toBeGreaterThanOrEqual(2)
    expect(rows.notification_deliveries.some(row => row.status === 'failed' || row.status === 'sent')).toBe(true)
    rows.attendance_requests = [{ employee_id: 'emp', date_from: today, status: 'pending', request_type: 'self_mark' }]
    expect((await runMissingAttendanceReminders('co', ['site'], today)).missing_count).toBe(0)
  })

  it('reminds a large roster without dropping recipients', async () => {
    rows.employees = Array.from({ length: 40 }, (_, i) => ({
      ...employee, id: `emp-${i}`, emp_code: `E${i}`, name: `Emp ${i}`,
    }))
    rows.push_devices = []
    const result = await runMissingAttendanceReminders('co', ['site'], today)
    expect(result.missing_count).toBe(40)
    expect(result.notifications).toBe(41)
  })

  it('still reminds an employee who has no warehouse assignment', async () => {
    rows.employees = [{ ...employee, warehouse_id: null }]
    const result = await runMissingAttendanceReminders('co', undefined, today)
    expect(result.missing_count).toBe(1)
    expect(result.notifications).toBe(3)
    expect(rows.app_notifications.map(row => row.employee_id)).toEqual([null, null, 'emp'])
  })

  it('uses local reminder hour and suppresses repeated claims', async () => {
    const before = await runSchedulerTick(new Date('2026-12-29T12:29:00Z'))
    expect(before.claimed_reminders).toBe(0)
    const at = new Date('2026-12-29T12:30:00Z')
    expect((await runSchedulerTick(at)).claimed_reminders).toBe(1)
    expect((await runSchedulerTick(at)).claimed_reminders).toBe(0)
    expect(rows.app_notifications).toHaveLength(2)
  })

  it('does not complete a reminder job as succeeded when push delivery fails', async () => {
    vi.mocked(sendFcmV1).mockResolvedValue({ sent: 0, failed: 1, skipped: false, invalidTokens: [], outcomes: [{ token: 'tok', ok: false, invalid: false }] })
    const summary = await runSchedulerTick(new Date('2026-12-29T12:30:00Z'))
    expect(summary.errors.some(error => /push delivery failed/.test(error))).toBe(true)
    expect(db.rpc).toHaveBeenCalledWith('complete_automation_job', expect.objectContaining({ p_status: 'failed' }))
  })

  it('keeps a recorded punch when attendance marking fails', async () => {
    rows.companies[0].check_in_enabled = true
    rows.companies[0].self_attendance_require_approval = false
    db.rpc.mockResolvedValueOnce({ data: [] })
    const result = await employeeCheckIn(scope)
    expect(result).toMatchObject({ ok: true, self_mark: { ok: false } })
    expect(rows.attendance_check_ins).toHaveLength(1)
  })

  it('reports a calendar failure rather than completing a successful job', async () => {
    rows.companies[0].auto_mark_weekly_offs = true
    failure = 'company_holidays'
    const info = await runSchedulerTick(new Date('2026-12-29T03:00:00Z'))
    expect(info.errors.some(e => e.includes('AUTO_MARK'))).toBe(true)
    expect(db.rpc).toHaveBeenCalledWith('complete_automation_job', expect.objectContaining({ p_status: 'failed' }))
  })
})
