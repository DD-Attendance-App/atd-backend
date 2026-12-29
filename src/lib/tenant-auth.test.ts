import { describe, expect, it } from 'vitest'
import {
  canAssignRole,
  interpretCompanyTableError,
  isAllowedCompanyProfileRole,
  isForbiddenPlatformRoleAssignment,
  resolveRequestedCompanyId,
  userIdsSharingCompanies,
  userIdsSharingWarehouses,
} from './tenant-auth.js'

describe('P0 / Phase1 tenant auth helpers', () => {
  describe('unauthorized role promotion', () => {
    it('forbids super_admin / platform_super_admin assignment', () => {
      expect(isForbiddenPlatformRoleAssignment('super_admin')).toBe(true)
      expect(isForbiddenPlatformRoleAssignment('platform_super_admin')).toBe(true)
      expect(isForbiddenPlatformRoleAssignment('admin')).toBe(false)
      expect(isAllowedCompanyProfileRole('super_admin')).toBe(false)
      expect(isAllowedCompanyProfileRole('admin')).toBe(true)
    })

    it('blocks assigning a higher role than self', () => {
      expect(canAssignRole('manager', 'admin')).toBe(false)
      expect(canAssignRole('admin', 'owner')).toBe(false)
      expect(canAssignRole('admin', 'manager')).toBe(true)
      expect(canAssignRole('owner', 'admin')).toBe(true)
      expect(canAssignRole('viewer', 'viewer')).toBe(true)
      expect(canAssignRole('admin', 'super_admin')).toBe(false)
    })
  })

  describe('global user listing prevention', () => {
    const memberships = [
      { user_id: 'u1', warehouse_id: 'w1' },
      { user_id: 'u2', warehouse_id: 'w1' },
      { user_id: 'u3', warehouse_id: 'w2' },
      { user_id: 'u4', warehouse_id: 'w3' },
    ]

    it('warehouse filter only returns users sharing caller warehouses', () => {
      const ids = userIdsSharingWarehouses('u1', ['w1'], memberships, false)
      expect(ids.has('u1')).toBe(true)
      expect(ids.has('u2')).toBe(true)
      expect(ids.has('u3')).toBe(false)
      expect(ids.has('u4')).toBe(false)
    })

    it('platform admin can see all membership users', () => {
      const ids = userIdsSharingWarehouses('plat', [], memberships, true)
      expect(ids.has('u1')).toBe(true)
      expect(ids.has('u4')).toBe(true)
    })

    it('company filter isolates two companies', () => {
      const cm = [
        { user_id: 'a1', company_id: 'cA', role: 'owner' },
        { user_id: 'a2', company_id: 'cA', role: 'admin' },
        { user_id: 'b1', company_id: 'cB', role: 'owner' },
        { user_id: 'b2', company_id: 'cB', role: 'manager' },
      ]
      const a = userIdsSharingCompanies('a1', ['cA'], cm, false)
      expect([...a].sort()).toEqual(['a1', 'a2'])
      const b = userIdsSharingCompanies('b1', ['cB'], cm, false)
      expect([...b].sort()).toEqual(['b1', 'b2'])
    })
  })

  describe('company header trust', () => {
    it('rejects X-Company-Id for non-member', () => {
      const r = resolveRequestedCompanyId('cB', ['cA'], false)
      expect(r.ok).toBe(false)
    })

    it('accepts membership company', () => {
      const r = resolveRequestedCompanyId('cA', ['cA', 'cC'], false)
      expect(r).toEqual({ ok: true, companyId: 'cA' })
    })

    it('does not default a multi-company admin to the first membership', () => {
      expect(resolveRequestedCompanyId(undefined, ['cA', 'cC'], false)).toEqual({ ok: true, companyId: null })
      expect(resolveRequestedCompanyId(undefined, ['cA'], false)).toEqual({ ok: true, companyId: 'cA' })
    })

    it('platform admin may select any company id', () => {
      const r = resolveRequestedCompanyId('cOther', [], true)
      expect(r).toEqual({ ok: true, companyId: 'cOther' })
    })
  })

  describe('TENANT_MODE fail-closed', () => {
    it('missing table is legacy only when TENANT_MODE off', () => {
      expect(interpretCompanyTableError('relation "company_members" does not exist', false)).toBe('legacy')
      expect(interpretCompanyTableError('relation "company_members" does not exist', true)).toBe('fail')
      expect(interpretCompanyTableError('connection reset', true)).toBe('fail')
      expect(interpretCompanyTableError('connection reset', false)).toBe('fail')
    })
  })
})
