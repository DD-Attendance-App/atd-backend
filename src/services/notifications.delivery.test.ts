import { beforeEach, describe, expect, it, vi } from 'vitest'
import { sendFcmV1 } from '../lib/push-fcm.js'
import { createNotificationsForAdmins } from './notifications.js'
import { runSchedulerTick } from './automation-scheduler.js'

const db = vi.hoisted(() => ({ from: vi.fn(), rpc: vi.fn() }))
vi.mock('../db/supabase.js', () => ({ getDb: () => db }))
vi.mock('../lib/push-fcm.js', () => ({ sendFcmV1: vi.fn() }))
vi.mock('./work-hours.js', () => ({ recoverMissingCheckouts: vi.fn() }))
vi.mock('./workforce-policy.js', () => ({ loadWorkforcePolicy: async () => ({ workforce_management_enabled: false }) }))
vi.mock('./workforce-leave-scheduler.js', () => ({ tickWorkforceLeaveJobs: vi.fn() }))
vi.mock('./auto-attendance.js', () => ({ autoMarkCalendarDay: vi.fn(async () => ({ marked: 0 })) }))

type Row = Record<string, unknown>
let rows: Record<string, Row[]>
let claims: Set<string>

function matches(row: Row, filters: Record<string, unknown>, ins: Record<string, unknown[]>) {
  return Object.entries(filters).every(([key, value]) => row[key] === value)
    && Object.entries(ins).every(([key, ids]) => ids.includes(row[key]))
}

beforeEach(() => {
  vi.clearAllMocks()
  claims = new Set()
  rows = {
    companies: [{
      id: 'co', status: 'active', timezone: 'Asia/Kolkata', attendance_reminder_enabled: true,
      attendance_reminder_hour: 18, missing_lookback_days: 1, auto_mark_lookback_days: 1,
      auto_mark_weekly_offs: false, auto_mark_holidays: false, self_attendance_enabled: false,
      self_attendance_require_approval: true, check_in_enabled: false,
    }],
    warehouses: [{ id: 'site', company_id: 'co', timezone: 'Asia/Kolkata', is_active: true }],
    employees: [{ id: 'emp', company_id: 'co', warehouse_id: 'site', is_active: true, joining_date: '2025-01-01', emp_code: 'E1', name: 'Emp' }],
    company_holidays: [],
    warehouse_weekly_offs: [],
    attendance_records: [],
    attendance_requests: [],
    monthly_salary: [],
    attendance_settings: [{ company_id: 'co', code: 'P' }],
    company_members: [
      { user_id: 'admin-a', company_id: 'co', role: 'admin', is_active: true },
      { user_id: 'admin-b', company_id: 'co', role: 'admin', is_active: true },
    ],
    warehouse_members: [
      { user_id: 'admin-a', warehouse_id: 'site' },
      { user_id: 'admin-b', warehouse_id: 'site' },
    ],
    app_notifications: [],
    push_devices: [
      { token: 'tok-a', company_id: 'co', audience: 'admin', user_id: 'admin-a' },
      { token: 'tok-b', company_id: 'co', audience: 'admin', user_id: 'admin-b' },
    ],
    notification_deliveries: [],
  }
  db.from.mockImplementation((table: string) => {
    const filters: Record<string, unknown> = {}
    const ins: Record<string, unknown[]> = {}
    let selected = rows[table] ?? []
    const query = {
      select: () => query,
      eq: (key: string, value: unknown) => { filters[key] = value; selected = (rows[table] ?? []).filter(row => matches(row, filters, ins)); return query },
      in: (key: string, ids: unknown[]) => { ins[key] = ids; selected = (rows[table] ?? []).filter(row => matches(row, filters, ins)); return query },
      match: () => query, is: () => query, order: () => query, lte: () => query, gte: () => query, or: () => query,
      insert: (row: Row | Row[]) => {
        selected = [row].flat().map(value => ({ id: 'new', ...value }))
        rows[table].push(...selected)
        return query
      },
      upsert: (row: Row | Row[]) => {
        const incoming = [row].flat()
        selected = []
        for (const value of incoming) {
          const existing = (rows[table] ?? []).find(old =>
            (value.reminder_key && old.reminder_key === value.reminder_key && table === 'app_notifications')
            || (table === 'notification_deliveries' && old.company_id === value.company_id && old.reminder_key === value.reminder_key && old.device_token === value.device_token),
          )
          if (existing) {
            Object.assign(existing, value)
            selected.push(existing)
          } else {
            const saved = { id: 'new', ...value }
            rows[table].push(saved)
            selected.push(saved)
          }
        }
        return query
      },
      update: (patch: Row) => {
        selected = (rows[table] ?? []).filter(row => matches(row, filters, ins))
        selected.forEach(row => Object.assign(row, patch))
        return query
      },
      delete: () => query,
      single: () => ({ data: selected[0] ?? null, error: null }),
      maybeSingle: () => ({ data: selected[0] ?? null, error: null }),
      then: (done: (value: unknown) => void) => done({ data: selected, error: null }),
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
    return { data: true }
  })
  vi.mocked(sendFcmV1).mockImplementation(async ({ tokens }) => ({
    sent: tokens.length, failed: 0, skipped: false, invalidTokens: [],
    outcomes: tokens.map(token => ({ token, ok: true, invalid: false })),
  }))
})

describe('notification retry and delivery accounting', () => {
  it('retries a previously failed recipient when a new recipient is present', async () => {
    rows.app_notifications = [{
      reminder_key: 'co:admin:admin-a:site:missing_attendance_today:2026-12-29',
      user_id: 'admin-a',
    }]
    rows.notification_deliveries = [{
      company_id: 'co',
      reminder_key: 'co:admin:admin-a:site:missing_attendance_today:2026-12-29',
      device_token: 'tok-a',
      status: 'failed',
    }]
    vi.mocked(sendFcmV1).mockImplementation(async ({ tokens }) => ({
      sent: tokens.length, failed: 0, skipped: false, invalidTokens: [],
      outcomes: tokens.map(token => ({ token, ok: true, invalid: false })),
    }))
    const push = { sent: 0, failed: 0, skipped: 0 }
    await createNotificationsForAdmins({
      companyId: 'co', type: 'missing_attendance_today', title: 't', body: 'b',
      warehouseId: 'site', reminderDate: '2026-12-29', pushStats: push,
    })
    expect(sendFcmV1.mock.calls.some(call => call[0].tokens.includes('tok-a'))).toBe(true)
    expect(sendFcmV1.mock.calls.some(call => call[0].tokens.includes('tok-b'))).toBe(true)
    expect(rows.notification_deliveries.find(row => row.device_token === 'tok-a')?.status).toBe('sent')
  })

  it('does not resend a confirmed successful delivery', async () => {
    rows.app_notifications = [{
      reminder_key: 'co:admin:admin-a:site:missing_attendance_today:2026-12-29',
      user_id: 'admin-a',
    }]
    rows.notification_deliveries = [{
      company_id: 'co',
      reminder_key: 'co:admin:admin-a:site:missing_attendance_today:2026-12-29',
      device_token: 'tok-a',
      status: 'sent',
    }]
    const push = { sent: 0, failed: 0, skipped: 0 }
    await createNotificationsForAdmins({
      companyId: 'co', type: 'missing_attendance_today', title: 't', body: 'b',
      warehouseId: 'site', reminderDate: '2026-12-29', pushStats: push,
    })
    expect(sendFcmV1.mock.calls.every(call => !call[0].tokens.includes('tok-a'))).toBe(true)
    expect(push.skipped).toBeGreaterThan(0)
  })

  it('reports Firebase unavailability as failed deliveries and fails the reminder job', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-29T12:30:00Z'))
    vi.mocked(sendFcmV1).mockResolvedValue({
      sent: 0, failed: 0, skipped: true, invalidTokens: [], outcomes: [],
    })
    const summary = await runSchedulerTick(new Date('2026-12-29T12:30:00Z'))
    expect(rows.notification_deliveries.every(row => row.status === 'failed')).toBe(true)
    expect(summary.errors.some(error => /push delivery failed/.test(error))).toBe(true)
    expect(db.rpc).toHaveBeenCalledWith('complete_automation_job', expect.objectContaining({ p_status: 'failed' }))
    vi.useRealTimers()
  })

  it('keeps warehouse scope on admin delivery keys', async () => {
    await createNotificationsForAdmins({
      companyId: 'co', type: 'missing_attendance_today', title: 't', body: 'b',
      warehouseId: 'site', reminderDate: '2026-12-29', pushStats: { sent: 0, failed: 0, skipped: 0 },
    })
    expect(rows.app_notifications[0].reminder_key).toBe('co:admin:admin-a:site:missing_attendance_today:2026-12-29')
    expect(rows.notification_deliveries[0].reminder_key).toBe(rows.app_notifications[0].reminder_key)
  })
})
