import { describe, expect, it } from 'vitest'
import { companyLocalClock } from './company-local-time.js'

describe('company local clock', () => {
  it('rolls the calendar date at local midnight rather than UTC midnight', () => {
    const before = companyLocalClock('Asia/Kolkata', new Date('2026-12-28T18:29:00Z'))
    const after = companyLocalClock('Asia/Kolkata', new Date('2026-12-28T18:31:00Z'))
    expect(before.date).toBe('2026-12-28')
    expect(after.date).toBe('2026-12-29')
  })

  it('keeps independent dates for sites in different time zones', () => {
    const at = new Date('2026-12-29T02:30:00Z')
    expect(companyLocalClock('Asia/Kolkata', at).date).toBe('2026-12-29')
    expect(companyLocalClock('America/Los_Angeles', at).date).toBe('2026-12-28')
  })
})
