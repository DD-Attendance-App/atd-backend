import { getDb } from '../db/supabase.js'

export type CompanyAttendancePolicy = {
  self_attendance_enabled: boolean
  self_attendance_require_approval: boolean
  check_in_enabled: boolean
  auto_mark_weekly_offs: boolean
  auto_mark_holidays: boolean
  attendance_reminder_enabled: boolean
  attendance_reminder_hour: number
  missing_lookback_days: number
  auto_mark_lookback_days: number
  salary_working_days: number
  timezone: string
  holiday_region_code: string | null
}

const POLICY_DEFAULTS: CompanyAttendancePolicy = {
  self_attendance_enabled: false,
  self_attendance_require_approval: true,
  check_in_enabled: false,
  auto_mark_weekly_offs: true,
  auto_mark_holidays: true,
  attendance_reminder_enabled: true,
  attendance_reminder_hour: 18,
  missing_lookback_days: 7,
  auto_mark_lookback_days: 7,
  salary_working_days: 26,
  timezone: 'Asia/Kolkata',
  holiday_region_code: null,
}

export async function loadCompanyAttendancePolicy(companyId: string): Promise<CompanyAttendancePolicy> {
  return await readAttendancePolicy(companyId, true) ?? { ...POLICY_DEFAULTS }
}

/** Settings reads must distinguish a failed read from a real default policy. */
export async function readAttendancePolicy(companyId: string, allowLegacy = false): Promise<CompanyAttendancePolicy | null> {
  const { data, error } = await getDb()
    .from('companies')
    .select(`
      self_attendance_enabled, self_attendance_require_approval, check_in_enabled,
      auto_mark_weekly_offs, auto_mark_holidays, attendance_reminder_enabled,
      attendance_reminder_hour, missing_lookback_days, auto_mark_lookback_days,
      salary_working_days, timezone,
      holiday_region_code
    `)
    .eq('id', companyId)
    .maybeSingle()

  if (error || !data) {
    // Pre-migration columns missing → safe defaults
    if (!allowLegacy) return null
    if (error && /column .* does not exist/i.test(error.message)) {
      const { data: basic } = await getDb()
        .from('companies')
        .select('salary_working_days, timezone')
        .eq('id', companyId)
        .maybeSingle()
      return {
        ...POLICY_DEFAULTS,
        salary_working_days: Number(basic?.salary_working_days) || 26,
        timezone: (basic?.timezone as string) || 'Asia/Kolkata',
      }
    }
    return { ...POLICY_DEFAULTS }
  }

  return {
    self_attendance_enabled: Boolean(data.self_attendance_enabled),
    self_attendance_require_approval: data.self_attendance_require_approval !== false,
    check_in_enabled: Boolean(data.check_in_enabled),
    auto_mark_weekly_offs: data.auto_mark_weekly_offs !== false,
    auto_mark_holidays: data.auto_mark_holidays !== false,
    attendance_reminder_enabled: data.attendance_reminder_enabled !== false,
    attendance_reminder_hour: Number(data.attendance_reminder_hour ?? 18),
    missing_lookback_days: Number(data.missing_lookback_days ?? 7),
    auto_mark_lookback_days: Number(data.auto_mark_lookback_days ?? data.missing_lookback_days ?? 7),
    salary_working_days: Number(data.salary_working_days) || 26,
    timezone: (data.timezone as string) || 'Asia/Kolkata',
    holiday_region_code: (data.holiday_region_code as string | null) ?? null,
  }
}

/** ISO weekday: 0=Sunday … 6=Saturday (matches JS Date#getUTCDay for date-only UTC). */
export function weekdayOfIsoDate(isoDate: string): number {
  const [y, m, d] = isoDate.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay()
}

export async function resolveWeeklyOffWeekdays(
  companyId: string,
  warehouseId: string | null,
): Promise<number[]> {
  const db = getDb()
  let q = db
    .from('warehouse_weekly_offs')
    .select('weekday, warehouse_id, is_active')
    .eq('company_id', companyId)
  const { data, error } = await q
  if (error || !data) throw new Error('Could not verify weekly offs.')

  return weeklyOffDays(data, warehouseId)
}

function weeklyOffDays(data: { weekday: number; warehouse_id: string | null; is_active: boolean | null }[], warehouseId: string | null) {
  const wh = warehouseId
    ? data.filter(r => r.warehouse_id === warehouseId)
    : []
  const companyLevel = data.filter(r => r.warehouse_id == null)
  const source = wh.length > 0 ? wh : companyLevel
  if (!source.length) return [0]
  return [...new Set(source.filter(r => r.is_active !== false).map(r => Number(r.weekday)).filter(n => n >= 0 && n <= 6))]
}

export async function resolveHolidayForDate(
  companyId: string,
  warehouseId: string | null,
  isoDate: string,
  verifiedPolicy?: CompanyAttendancePolicy,
): Promise<{ name: string; kind: string; region_code?: string | null } | null> {
  const db = getDb()
  const policy = verifiedPolicy ?? await readAttendancePolicy(companyId)
  if (!policy) throw new Error('Could not verify the attendance policy.')
  const { data, error } = await db
    .from('company_holidays')
    .select('name, kind, warehouse_id, region_code')
    .eq('company_id', companyId)
    .eq('holiday_date', isoDate)
    .eq('is_active', true)
  if (error || !data) throw new Error('Could not verify holidays.')
  if (!data.length) return null

  return holidayForSite(data, policy, warehouseId)
}

type CalendarHoliday = { name: string; kind: string; warehouse_id: string | null; region_code: string | null }

function holidayForSite(data: CalendarHoliday[], policy: CompanyAttendancePolicy, warehouseId: string | null) {
  const regionOk = (h: { region_code?: string | null; kind?: string }) => {
    if (!h.region_code) return true
    if (!policy.holiday_region_code) return h.kind !== 'state'
    return h.region_code === policy.holiday_region_code
  }

  const eligible = data.filter(regionOk).sort((a, b) =>
    Number(b.region_code === policy.holiday_region_code) - Number(a.region_code === policy.holiday_region_code))
  const whMatch = warehouseId
    ? eligible.find(h => h.warehouse_id === warehouseId)
    : null
  const companyMatch = eligible.find(h => h.warehouse_id == null)
  // Warehouse-specific holiday overrides company-level for that site.
  const hit = whMatch ?? companyMatch
  return hit ? { name: hit.name, kind: hit.kind, region_code: hit.region_code } : null
}

export type DayKind = 'working' | 'weekly_off' | 'holiday'

/** Load one calendar for this scan, retaining the single-day site and region rules. */
export async function loadCalendarRange(companyId: string, dates: string[]) {
  const db = getDb()
  const [policy, holidays, weekly] = await Promise.all([
    readAttendancePolicy(companyId),
    db.from('company_holidays').select('holiday_date, name, kind, warehouse_id, region_code')
      .eq('company_id', companyId).eq('is_active', true).in('holiday_date', dates),
    db.from('warehouse_weekly_offs').select('weekday, warehouse_id, is_active').eq('company_id', companyId),
  ])
  if (!policy || holidays.error || weekly.error || !holidays.data || !weekly.data) {
    throw new Error('Unable to verify the attendance calendar.')
  }
  const weeklyRows = weekly.data
  const offs = new Map<string | null, number[]>()
  const byDate = new Map<string, CalendarHoliday[]>()
  for (const holiday of holidays.data) {
    const rows = byDate.get(holiday.holiday_date) ?? []
    rows.push(holiday)
    byDate.set(holiday.holiday_date, rows)
  }
  return (warehouseId: string | null, date: string): DayKind => {
    if (holidayForSite(byDate.get(date) ?? [], policy, warehouseId)) return 'holiday'
    let days = offs.get(warehouseId)
    if (!days) {
      days = weeklyOffDays(weeklyRows, warehouseId)
      offs.set(warehouseId, days)
    }
    return days.includes(weekdayOfIsoDate(date)) ? 'weekly_off' : 'working'
  }
}

export async function classifyDay(
  companyId: string,
  warehouseId: string | null,
  isoDate: string,
  verifiedPolicy?: CompanyAttendancePolicy,
): Promise<{ kind: DayKind; holiday?: { name: string; kind: string } }> {
  const holiday = await resolveHolidayForDate(companyId, warehouseId, isoDate, verifiedPolicy)
  if (holiday) return { kind: 'holiday', holiday }
  const offs = await resolveWeeklyOffWeekdays(companyId, warehouseId)
  if (offs.includes(weekdayOfIsoDate(isoDate))) return { kind: 'weekly_off' }
  return { kind: 'working' }
}
