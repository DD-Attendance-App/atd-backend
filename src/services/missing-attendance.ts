import { getDb } from '../db/supabase.js'
import {
  classifyDay,
  loadCompanyAttendancePolicy,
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
  if (input.warehouseId) empQ = empQ.eq('warehouse_id', input.warehouseId)

  const { data: employees, error } = await empQ
  if (error || !employees) throw new Error(error?.message ?? 'Unable to load employees')

  const dates = eachDate(input.from, input.to)
  if (!dates.length || !employees.length) {
    return { missing: [], from: input.from, to: input.to }
  }

  const ids = employees.map(e => e.id)
  const { data: records } = await db
    .from('attendance_records')
    .select('employee_id, date')
    .eq('company_id', input.companyId)
    .in('employee_id', ids)
    .gte('date', input.from)
    .lte('date', input.to)

  const marked = new Set((records ?? []).map(r => `${r.employee_id}:${r.date}`))
  const dayCache = new Map<string, DayKind>()
  const missing: MissingRow[] = []

  for (const date of dates) {
    for (const emp of employees) {
      if (!isDateWithinEmployment(date, emp)) continue
      const cacheKey = `${emp.warehouse_id ?? 'co'}:${date}`
      let kind = dayCache.get(cacheKey)
      if (!kind) {
        const classified = await classifyDay(input.companyId, emp.warehouse_id, date)
        kind = classified.kind
        dayCache.set(cacheKey, kind)
      }
      if (!input.includeOffDays && kind !== 'working') continue
      if (marked.has(`${emp.id}:${date}`)) continue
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

export async function runMissingAttendanceReminders(companyId: string): Promise<{
  missing_count: number
  notifications: number
}> {
  const policy = await loadCompanyAttendancePolicy(companyId)
  if (!policy.attendance_reminder_enabled) {
    return { missing_count: 0, notifications: 0 }
  }

  const today = new Date().toISOString().slice(0, 10)
  const lookback = Math.max(1, Math.min(62, policy.missing_lookback_days))
  const fromDate = new Date(Date.parse(today) - (lookback - 1) * 86400000).toISOString().slice(0, 10)

  const { missing } = await findMissingAttendance({
    companyId,
    from: fromDate,
    to: today,
    includeOffDays: false,
  })

  if (missing.length === 0) return { missing_count: 0, notifications: 0 }

  const todayMissing = missing.filter(m => m.date === today)
  const historical = missing.filter(m => m.date < today)

  let notifications = 0
  if (todayMissing.length > 0) {
    const n = await createNotificationsForAdmins({
      companyId,
      type: 'missing_attendance_today',
      title: `${todayMissing.length} unmarked today`,
      body: `Attendance is still missing for ${todayMissing.length} employee(s) on ${today}.`,
      payload: { date: today, count: todayMissing.length },
    })
    notifications += n
  }
  if (historical.length > 0) {
    const n = await createNotificationsForAdmins({
      companyId,
      type: 'missing_attendance_history',
      title: `${historical.length} historical gaps`,
      body: `${historical.length} working-day gap(s) from ${fromDate} to yesterday.`,
      payload: { from: fromDate, to: today, count: historical.length },
    })
    notifications += n
  }

  // Notify employees missing today (self-service nudge)
  const byEmp = new Map<string, number>()
  for (const row of todayMissing) byEmp.set(row.employee_id, (byEmp.get(row.employee_id) ?? 0) + 1)
  for (const [employeeId] of byEmp) {
    await notifyEmployee({
      companyId,
      employeeId,
      type: 'missing_attendance_today',
      title: 'Mark your attendance',
      body: `Your attendance for ${today} is not marked yet.`,
      payload: { date: today },
      push: true,
    })
    notifications += 1
  }

  return { missing_count: missing.length, notifications }
}
