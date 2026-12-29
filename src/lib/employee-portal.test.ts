import { describe, expect, it } from 'vitest'
import { employeePortalOpen } from './employee-portal.js'

describe('employeePortalOpen', () => {
  it('allows active employees', () => {
    expect(employeePortalOpen({ is_active: true })).toBe(true)
  })

  it('allows archived employees through last working day', () => {
    expect(employeePortalOpen({
      is_active: false, last_working_day: '2026-12-31',
    }, '2026-12-29')).toBe(true)
  })

  it('blocks archived employees after last working day', () => {
    expect(employeePortalOpen({
      is_active: false, last_working_day: '2026-12-01',
    }, '2026-12-29')).toBe(false)
  })
})
