import { describe, expect, it } from 'vitest'
import { friendlyWorkspaceError } from './workspace-onboarding.js'

describe('friendlyWorkspaceError', () => {
  it('humanizes warehouse code conflicts', () => {
    expect(friendlyWorkspaceError('duplicate key uq_warehouses_company_code')).toMatch(/site code/)
  })

})