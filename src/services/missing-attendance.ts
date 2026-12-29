import { getDb } from '../db/supabase.js'
import { companyLocalClock } from '../lib/company-local-time.js'
import {
  loadCalendarRange,
  readAttendancePolicy,
  type DayKind,
} from './attendance-calendar.js'
import { isDateWithinEmployment } from '../lib/employee-eligibility.js'
import { createNotificationsForAdmins, notifyEmployee } from './notifications.js'

export type MissingRow = {
  employee_id: string
  emp_code: string
  name: string
  warehouse_id: string | null
  date: string
  day_kind: DayKind
}

function eachDate(from: string, to: string, max = 62): string[] {
  const out: string[] = []
  let t = Date.parse(from)
  const end = Date.parse(to)
  if (!Number.isFinite(t) || !Number.isFinite(end) || end < t) return out
  while (t <= end && out.length < max) {
    out.push(new Date(t).toISOString().slice(0, 10))
    t += 86400000
  }
  return out
}

export async function findMissingAttendance(input: {
  companyId: string
  warehouseId?: string | null
  warehouseIds?: string[]
  from: string
  to: string
  includeOffDays?: boolean
}): Promise<{ missing: MissingRow[]; from: string; to: string }> {
  const db = getDb()
  let empQ = db
    .from('employees')
    .select('id, emp_code, name, warehouse_id, joining_date, exit_date, last_working_day')
    .eq('company_id', input.companyId)
    .eq('is_active', true)
  if (input.warehouseIds && !input.warehouseIds.length) return { missing: [], from: input.from, to: input.to }
  if (input.warehouseIds) empQ = empQ.in('warehouse_id', input.warehouseIds)
  if (input.warehouseId) empQ = empQ.eq('warehouse_id', input.warehouseId)

  const { data: employees, error } = await empQ
  if (error || !employees) throw new Error(error?.message ?? 'Unable to load employees')

  const dates = eachDate(input.from, input.to)
  if (!dates.length || !employees.length) {
    return { missing: [], from: input.from, to: input.to }
  }

  const ids = employees.map(e => e.id)
  const [{ data: records, error: recordsError }, classify, requests, payroll] = await Promise.all([
    db
      .from('attendance_records')
      .select('employee_id, date')
      .eq('company_id', input.companyId)
      .in('employee_id', ids)
      .gte('date', input.from)
      .lte('date', input.to),
    loadCalendarRange(input.companyId, dates),
    db.from('attendance_requests').select('employee_id, date_from, date_to, status, request_type')
      .eq('company_id', input.companyId).in('employee_id', ids).lte('date_from', input.to)
      .or(`date_to.gte.${input.from},and(date_to.is.null,date_from.gte.${input.from})`)
      .in('status', ['approved', 'pending']),
    db.from('monthly_salary').select('employee_id, month, year')
      .eq('company_id', input.companyId).in('employee_id', ids).eq('is_finalized', true)
      .gte('year', Number(input.from.slice(0, 4))).lte('year', Number(input.to.slice(0, 4))),
  ])

  if (recordsError || !records || requests.error || !requests.data || payroll.error || !payroll.data) throw new Error('Could not verify attendance records.')
  const marked = new Set((records ?? []).map(r => `${r.employee_id}:${r.date}`))
  const protectedMonths = new Set(payroll.data.map(row =>
    `${row.employee_id}:${row.year}-${String(row.month).padStart(2, '0')}`))
  for (const row of requests.data) {
    if (row.status !== 'approved' && row.request_type !== 'self_mark') continue
    for (const date of dates) {
      if (row.date_from <= date && date <= (row.date_to ?? row.date_from)) marked.add(`${row.employee_id}:${date}`)
    }
  }
  const dayCache = new Map<string, DayKind>()
  const missing: MissingRow[] = []

  for (const date of dates) {
    for (const emp of employees) {
      if (!isDateWithinEmployment(date, emp)) continue
      const cacheKey = `${emp.warehouse_id ?? 'co'}:${date}`
      let kind = dayCache.get(cacheKey)
      if (!kind) {
        kind = classify(emp.warehouse_id, date)
        dayCache.set(cacheKey, kind)
      }
      if (!input.includeOffDays && kind !== 'working') continue
      if (marked.has(`${emp.id}:${date}`) || protectedMonths.has(`${emp.id}:${date.slice(0, 7)}`)) continue
      missing.push({
        employee_id: emp.id,
        emp_code: emp.emp_code,
        name: emp.name,
        warehouse_id: emp.warehouse_id,
        date,
        day_kind: kind,
      })
    }
  }

  return { missing, from: input.from, to: input.to }
}

export async function runMissingAttendanceReminders(companyId: string, warehouseIds?: string[], runDate?: string) {
  const policy = await readAttendancePolicy(companyId)
  if (!policy) throw new Error('Reminder policy unavailable')
  const push = { sent: 0, failed: 0, skipped: 0 }
  if (!policy.attendance_reminder_enabled) return { missing_count: 0, notifications: 0, push }
  const today = runDate ?? companyLocalClock(policy.timezone).date
  const lookback = Math.max(1, Math.min(62, policy.missing_lookback_days))
  const fromDate = new Date(Date.parse(today) - (lookback - 1) * 86400000).toISOString().slice(0, 10)

  const { missing } = await findMissingAttendance({
    companyId,
    warehouseIds,
    from: fromDate,
    to: today,
    includeOffDays: false,
  })

  let notifications = 0
  const sites = new Set(missing.map(row => row.warehouse_id))
  for (const site of sites) {
    const rows = missing.filter(row => row.warehouse_id === site)
    const todayMissing = rows.filter(row => row.date === today)
    const historical = rows.length - todayMissing.length
    for (const [type, count] of [['missing_attendance_today', todayMissing.length], ['missing_attendance_history', historical]] as const) {
      if (!count) continue
      notifications += await createNotificationsForAdmins({
        companyId, type, warehouseId: site, reminderDate: today, pushStats: push,
        title: type === 'missing_attendance_today' ? 'Unmarked attendance' : 'Historical attendance gaps',
        body: site
          ? `${count} working-day gaps at your site. Open Attendance to review.`
          : `${count} working-day gaps for employees without a site. Open Attendance to review.`,
        payload: { date: today, count, warehouse_id: site },
      })
    }
    if (!policy.self_attendance_enabled) continue
    for (const row of todayMissing) {
      notifications += await notifyEmployee({
        companyId, employeeId: row.employee_id, type: 'missing_attendance_today',
        title: 'Mark your attendance', body: 'Your attendance is still unmarked.',
        payload: { date: today }, push: true, reminderDate: today, pushStats: push,
      })
    }
  }
  return { missing_count: missing.length, notifications, push }
}
