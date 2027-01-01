import type { SupabaseClient } from '@supabase/supabase-js'
import {
  CANONICAL_ATTENDANCE_TYPES,
  DEFAULT_SALARY_WORKING_DAYS,
  DEFAULT_WEEKLY_OFF_WEEKDAY,
} from '../lib/canonical-attendance-types.js'

export type ProvisionOptions = {
  weeklyOffWeekday?: number
  salaryWorkingDays?: number
  seedIndiaHolidays?: boolean
}

export type ProvisionResult = {
  ok: boolean
  via: 'rpc' | 'fallback' | 'skipped'
  inserted_types?: number
  inserted_weekly_offs?: number
  inserted_holidays?: number
  error?: string
}

function indiaSeedDates(year: number): Array<{ holiday_date: string; name: string; kind: string }> {
  return [
    { holiday_date: `${year}-01-26`, name: 'Republic Day', kind: 'national' },
    { holiday_date: `${year}-08-15`, name: 'Independence Day', kind: 'national' },
    { holiday_date: `${year}-10-02`, name: 'Gandhi Jayanti', kind: 'national' },
    { holiday_date: `${year}-12-25`, name: 'Christmas', kind: 'festival' },
    { holiday_date: `${year + 1}-01-26`, name: 'Republic Day', kind: 'national' },
    { holiday_date: `${year + 1}-08-15`, name: 'Independence Day', kind: 'national' },
    { holiday_date: `${year + 1}-10-02`, name: 'Gandhi Jayanti', kind: 'national' },
    { holiday_date: `${year + 1}-12-25`, name: 'Christmas', kind: 'festival' },
  ]
}

/** Idempotent: insert missing defaults only; never overwrite existing settings. */
export async function provisionCompanyAttendanceDefaults(
  db: SupabaseClient,
  companyId: string,
  options: ProvisionOptions = {},
): Promise<ProvisionResult> {
  if (!companyId) return { ok: false, via: 'skipped', error: 'company required' }

  const weekday = options.weeklyOffWeekday ?? DEFAULT_WEEKLY_OFF_WEEKDAY
  const divisor = options.salaryWorkingDays ?? DEFAULT_SALARY_WORKING_DAYS
  const seedHolidays = options.seedIndiaHolidays === true

  const { data: rpcData, error: rpcError } = await db.rpc('provision_company_attendance_defaults', {
    p_company: companyId,
    p_weekly_off_weekday: weekday,
    p_salary_working_days: divisor,
    p_seed_india_holidays: seedHolidays,
  })

  if (!rpcError && rpcData) {
    const row = rpcData as {
      inserted_types?: number
      inserted_weekly_offs?: number
      inserted_holidays?: number
    }
    return {
      ok: true,
      via: 'rpc',
      inserted_types: row.inserted_types ?? 0,
      inserted_weekly_offs: row.inserted_weekly_offs ?? 0,
      inserted_holidays: row.inserted_holidays ?? 0,
    }
  }

  // Fallback when migration not yet applied: insert types only if company has none.
  const missingRpc = /PGRST202|Could not find the function|does not exist/i.test(rpcError?.message ?? '')
  if (!missingRpc && rpcError) {
    return { ok: false, via: 'rpc', error: rpcError.message }
  }

  const { count, error: countErr } = await db
    .from('attendance_settings')
    .select('id', { count: 'exact', head: true })
    .eq('company_id', companyId)
  if (countErr) return { ok: false, via: 'fallback', error: countErr.message }

  let insertedTypes = 0
  const rows = CANONICAL_ATTENDANCE_TYPES.map(t => ({
    company_id: companyId,
    ...t,
    is_active: true,
  }))
  if ((count ?? 0) === 0) {
    const { error: insErr, data: inserted } = await db
      .from('attendance_settings')
      .insert(rows)
      .select('id')
    if (insErr && !/duplicate|unique/i.test(insErr.message)) {
      return { ok: false, via: 'fallback', error: insErr.message }
    }
    insertedTypes = inserted?.length ?? rows.length
  } else {
    // Legacy companies may have partial types (e.g. Present only) — add missing HD/WO without overwriting.
    for (const row of rows) {
      const { error: upsertErr } = await db.from('attendance_settings').upsert(
        row as Record<string, unknown>,
        { onConflict: 'company_id,code', ignoreDuplicates: true },
      )
      if (!upsertErr) insertedTypes += 1
      else if (!/duplicate|unique/i.test(upsertErr.message)) {
        return { ok: false, via: 'fallback', error: upsertErr.message }
      }
    }
  }

  await db
    .from('companies')
    .update({
      salary_working_days: divisor,
      updated_at: new Date().toISOString(),
    })
    .eq('id', companyId)

  let insertedOffs = 0
  const { error: offErr } = await db.from('warehouse_weekly_offs').upsert({
    company_id: companyId,
    warehouse_id: null,
    weekday,
    is_active: true,
  }, { onConflict: 'company_id,warehouse_id,weekday', ignoreDuplicates: true })
  if (!offErr) insertedOffs = 1
  // Table may not exist pre-migration — ignore.

  let insertedHolidays = 0
  if (seedHolidays) {
    const year = new Date().getFullYear()
    const holidays = indiaSeedDates(year).map(h => ({
      company_id: companyId,
      warehouse_id: null,
      ...h,
      is_active: true,
    }))
    const { error: hErr, data: holidayRows } = await db
      .from('company_holidays')
      .upsert(holidays, { onConflict: 'company_id,warehouse_id,holiday_date', ignoreDuplicates: true })
      .select('id')
    if (!hErr) insertedHolidays = holidayRows?.length ?? 0
  }

  return {
    ok: true,
    via: 'fallback',
    inserted_types: insertedTypes,
    inserted_weekly_offs: insertedOffs,
    inserted_holidays: insertedHolidays,
  }
}
