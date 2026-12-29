import { describe, expect, it, vi } from 'vitest'

vi.mock('../config.js', () => ({ env: { TENANT_MODE: true } }))

import { employeeTokenVersionMatches, missingEmpTokenVersion } from './employee-session.js'

describe('employee session version', () => {
  it('does not accept a missing column after tenant mode requires v17', () => {
    expect(missingEmpTokenVersion('column emp_token_version does not exist')).toBe(true)
    expect(employeeTokenVersionMatches(undefined, 4, false)).toBe(false)
  })

  it('rejects a token issued before logout or PIN change', () => {
    expect(employeeTokenVersionMatches(1, 2, true)).toBe(false)
    expect(employeeTokenVersionMatches(2, 2, true)).toBe(true)
    expect(employeeTokenVersionMatches(undefined, 1, true)).toBe(false)
  })
})
