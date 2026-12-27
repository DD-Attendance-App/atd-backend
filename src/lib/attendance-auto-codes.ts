import { getDb } from '../db/supabase.js'

/** Payroll-safe auto-mark intents map to canonical codes (see CANONICAL_ATTENDANCE_TYPES). */
export type AutoMarkIntent = 'holiday' | 'weekly_off'

const PREFERRED_CODE: Record<AutoMarkIntent, 'HD' | 'WO'> = {
  holiday: 'HD',
  weekly_off: 'WO',
}

/** HD/WO must be `no_effect` per CALC_RULES — never salary deduct/credit codes. */
const PAYROLL_SAFE_CALC = 'no_effect'

export async function resolveAutoMarkStatusCode(
  companyId: string,
  intent: AutoMarkIntent,
): Promise<{ code: 'HD' | 'WO' } | { error: string }> {
  const preferred = PREFERRED_CODE[intent]
  const { data, error } = await getDb()
    .from('attendance_settings')
    .select('code, calc_type, is_active')
    .eq('company_id', companyId)
    .in('code', ['HD', 'WO'])

  if (error) return { error: error.message }

  const row = (data ?? []).find(r => r.code === preferred && r.is_active !== false)
  if (!row) {
    return { error: `Active attendance code ${preferred} is required for auto-mark` }
  }
  if (row.calc_type !== PAYROLL_SAFE_CALC) {
    return {
      error: `${preferred} must use calc_type ${PAYROLL_SAFE_CALC} (found ${row.calc_type ?? 'unknown'})`,
    }
  }
  return { code: preferred }
}