import { describe, expect, it } from 'vitest'
import {
  isCompanyProfileRole,
  isPlatformRole,
  mapLegacyUserToCompanyRole,
  mapWarehouseRoleToCompany,
} from './company-roles.js'

describe('company-roles', () => {
  it('allows only company profile roles', () => {
    expect(isCompanyProfileRole('admin')).toBe(true)
    expect(isCompanyProfileRole('manager')).toBe(true)
    expect(isCompanyProfileRole('viewer')).toBe(true)
    expect(isCompanyProfileRole('super_admin')).toBe(false)
    expect(isCompanyProfileRole('employee')).toBe(false)
  })

  it('detects platform roles', () => {
    expect(isPlatformRole('super_admin')).toBe(true)
    expect(isPlatformRole('admin', true)).toBe(true)
    expect(isPlatformRole('admin', false)).toBe(false)
  })

  it('never promotes warehouse manager/viewer to company admin (P1-C01)', () => {
    expect(mapWarehouseRoleToCompany('manager')).toBe('manager')
    expect(mapWarehouseRoleToCompany('viewer')).toBe('viewer')
    expect(mapWarehouseRoleToCompany('owner')).toBe('admin') // site owner ≠ company owner
    const mgr = mapLegacyUserToCompanyRole({
      profileRole: 'manager',
      isPlatform: false,
      warehouseRoles: ['admin'],
      isVerifiedOwner: false,
    })
    expect(mgr.role).toBe('manager')
    expect(mgr.ambiguous).toBe(true)

    const viewer = mapLegacyUserToCompanyRole({
      profileRole: 'viewer',
      isPlatform: false,
      warehouseRoles: ['owner', 'admin'],
      isVerifiedOwner: false,
    })
    expect(viewer.role).toBe('viewer')

    const owner = mapLegacyUserToCompanyRole({
      profileRole: 'admin',
      isPlatform: true,
      warehouseRoles: ['owner'],
      isVerifiedOwner: true,
    })
    expect(owner.role).toBe('owner')
  })
})
