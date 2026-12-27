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
    .select('weekday, warehouse_id')
    .eq('company_id', companyId)
    .eq('is_active', true)
  const { data, error } = await q
  if (error || !data) return [0]

  const wh = warehouseId
    ? data.filter(r => r.warehouse_id === warehouseId)
    : []
  const companyLevel = data.filter(r => r.warehouse_id == null)
  const source = wh.length > 0 ? wh : companyLevel
  const days = [...new Set(source.map(r => Number(r.weekday)).filter(n => n >= 0 && n <= 6))]
  return days.length ? days : [0]
}

export async function resolveHolidayForDate(
  companyId: string,
  warehouseId: string | null,
  isoDate: string,
): Promise<{ name: string; kind: string; region_code?: string | null } | null> {
  const db = getDb()
  const policy = await loadCompanyAttendancePolicy(companyId)
  const { data, error } = await db
    .from('company_holidays')
    .select('name, kind, warehouse_id, region_code')
    .eq('company_id', companyId)
    .eq('holiday_date', isoDate)
    .eq('is_active', true)
  if (error || !data?.length) return null

  const regionOk = (h: { region_code?: string | null; kind?: string }) => {
    if (!h.region_code) return true
    if (!policy.holiday_region_code) return h.kind !== 'state'
    return h.region_code === policy.holiday_region_code
  }

  const eligible = data.filter(regionOk)
  const whMatch = warehouseId
    ? eligible.find(h => h.warehouse_id === warehouseId)
    : null
  const companyMatch = eligible.find(h => h.warehouse_id == null)
  // Warehouse-specific holiday overrides company-level for that site.
  const hit = whMatch ?? companyMatch
  return hit ? { name: hit.name, kind: hit.kind, region_code: hit.region_code } : null
}

export type DayKind = 'working' | 'weekly_off' | 'holiday'

export async function classifyDay(
  companyId: string,
  warehouseId: string | null,
  isoDate: string,
): Promise<{ kind: DayKind; holiday?: { name: string; kind: string } }> {
  const holiday = await resolveHolidayForDate(companyId, warehouseId, isoDate)
  if (holiday) return { kind: 'holiday', holiday }
  const offs = await resolveWeeklyOffWeekdays(companyId, warehouseId)
  if (offs.includes(weekdayOfIsoDate(isoDate))) return { kind: 'weekly_off' }
  return { kind: 'working' }
}
