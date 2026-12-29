import { describe, expect, it } from 'vitest'
import { effectiveAdminRole } from './effective-admin-role.js'

describe('effectiveAdminRole', () => {
  it('uses company_role for permissions when present', () => {
    expect(effectiveAdminRole({ role: 'admin', company_role: 'viewer' })).toBe('viewer')
  })

  it('maps owner company_role to admin capability tier', () => {
    expect(effectiveAdminRole({ role: 'viewer', company_role: 'owner' })).toBe('admin')
  })

  it('keeps super_admin', () => {
    expect(effectiveAdminRole({ role: 'admin', is_super_admin: true, company_role: 'viewer' })).toBe('super_admin')
  })

  it('does not fall back to the global admin role in tenant mode', () => {
    expect(effectiveAdminRole({ role: 'admin', company_role: null }, { tenantMode: true })).toBe('')
  })
})