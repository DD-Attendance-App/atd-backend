import { describe, expect, it } from 'vitest'
import { instantToLocalDate, zonedWallClockToUtc } from './workforce-local-time.js'
import { shiftWindowBounds } from '../services/work-hours.js'

describe('workforce-local-time DST and overnight', () => {
  it('maps Asia/Kolkata wall clock to stable local date', () => {
    const utc = zonedWallClockToUtc('2026-08-01', '23:30:00', 'Asia/Kolkata')
    expect(instantToLocalDate(new Date(utc).toISOString(), 'Asia/Kolkata')).toBe('2026-08-01')
  })

  it('overnight shift end rolls to next local calendar day', () => {
    const shift = {
      id: 'x', name: 'Night', start_local: '22:00:00', end_local: '06:00:00', crosses_midnight: true,
      paid_break_minutes: 0, unpaid_break_minutes: 0, late_grace_minutes: null, early_grace_minutes: null,
      expected_work_minutes: 480,
    }
    const { startMs, endMs } = shiftWindowBounds('2026-08-01', shift, 'Asia/Kolkata')
    expect(endMs).toBeGreaterThan(startMs)
    expect(instantToLocalDate(new Date(endMs).toISOString(), 'Asia/Kolkata')).toBe('2026-08-02')
  })
})