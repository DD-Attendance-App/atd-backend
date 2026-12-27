export type AttendanceFingerprintRow = {
  date?: string | null
  status: string
  ot_hours?: number | string | null
  updated_at?: string | null
  revision?: string | null
}

/** Stable hash input for payroll preview freshness (attendance edits after open). */
export function buildAttendanceFingerprint(records: AttendanceFingerprintRow[]): string {
  return records
    .slice()
    .sort((a, b) => {
      const da = String(a.date ?? '')
      const db = String(b.date ?? '')
      if (da !== db) return da.localeCompare(db)
      return a.status.localeCompare(b.status)
    })
    .map(r => `${r.date ?? ''}:${r.status}:${r.ot_hours ?? ''}:${r.revision ?? r.updated_at ?? ''}`)
    .join('|')
}