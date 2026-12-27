import { buildAttendanceFingerprint, type AttendanceFingerprintRow } from './attendance-fingerprint.js'

export type AdvanceFingerprintRow = {
  id?: string | null
  amount: number | string
  /** Prefer created_at — advance_payments has no updated_at on production schema. */
  created_at?: string | null
  updated_at?: string | null
}

export type SettingFingerprintRow = {
  code: string
  calc_type: string
  fixed_amount: number | string
  multiplier: number | string
  updated_at?: string | null
}

export type OverrideFingerprintRow = {
  type_code: string
  override_amount: number | string | null
  override_multiplier: number | string | null
}

export function buildAdvanceFingerprint(rows: AdvanceFingerprintRow[]): string {
  return rows
    .slice()
    .sort((a, b) => String(a.id ?? '').localeCompare(String(b.id ?? '')))
    .map(r => `${r.id ?? ''}:${Number(r.amount)}:${r.updated_at ?? r.created_at ?? ''}`)
    .join('|')
}

export function buildSettingsFingerprint(rows: SettingFingerprintRow[]): string {
  return rows
    .slice()
    .sort((a, b) => a.code.localeCompare(b.code))
    .map(r => `${r.code}:${r.calc_type}:${Number(r.fixed_amount)}:${Number(r.multiplier)}:${r.updated_at ?? ''}`)
    .join('|')
}

export function buildOverridesFingerprint(rows: OverrideFingerprintRow[]): string {
  return rows
    .slice()
    .sort((a, b) => a.type_code.localeCompare(b.type_code))
    .map(r => `${r.type_code}:${r.override_amount ?? ''}:${r.override_multiplier ?? ''}`)
    .join('|')
}

export function buildPayrollPreviewFingerprint(parts: {
  attendance: AttendanceFingerprintRow[]
  advances: AdvanceFingerprintRow[]
  settings: SettingFingerprintRow[]
  overrides: OverrideFingerprintRow[]
  salaryWorkingDays: number
  employeeMonthlySalary: number
}): string {
  const attendance = buildAttendanceFingerprint(parts.attendance)
  const advances = buildAdvanceFingerprint(parts.advances)
  const settings = buildSettingsFingerprint(parts.settings)
  const overrides = buildOverridesFingerprint(parts.overrides)
  return [
    `att:${attendance}`,
    `adv:${advances}`,
    `set:${settings}`,
    `ovr:${overrides}`,
    `div:${parts.salaryWorkingDays}`,
    `sal:${parts.employeeMonthlySalary}`,
  ].join('||')
}