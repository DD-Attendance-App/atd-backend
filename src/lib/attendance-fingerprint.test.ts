import { describe, expect, it } from 'vitest'
import { buildAttendanceFingerprint } from './attendance-fingerprint.js'

describe('buildAttendanceFingerprint', () => {
  it('orders by date and includes status revisions', () => {
    const a = buildAttendanceFingerprint([
      { date: '2026-04-02', status: 'P', revision: 'b' },
      { date: '2026-04-01', status: 'A', updated_at: 't1' },
    ])
    const b = buildAttendanceFingerprint([
      { date: '2026-04-01', status: 'A', updated_at: 't1' },
      { date: '2026-04-02', status: 'P', revision: 'b' },
    ])
    expect(a).toBe(b)
    expect(a).toContain('2026-04-01:A::t1')
  })

  it('changes when attendance status changes', () => {
    const before = buildAttendanceFingerprint([{ date: '2026-04-01', status: 'P', revision: '1' }])
    const after = buildAttendanceFingerprint([{ date: '2026-04-01', status: 'A', revision: '2' }])
    expect(before).not.toBe(after)
  })
})