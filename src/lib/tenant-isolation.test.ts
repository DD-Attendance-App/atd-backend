import { describe, expect, it } from 'vitest'
import {
  canAssignRole,
  interpretCompanyTableError,
  isForbiddenPlatformRoleAssignment,
  resolveRequestedCompanyId,
  userIdsSharingCompanies,
  userIdsSharingWarehouses,
} from './tenant-auth.js'
import { applyCompanyFilter } from './company-scope.js'
import { canAccessAllWarehouses, warehouseAllowedForAdmin } from './warehouse-scope.js'
import type { AdminUser } from '../types/auth.js'

/**
 * Phase 1 isolation matrix: two companies × multiple roles.
 * Pure logic + filter contracts (no live DB required for CI).
 */

const CO_A = '11111111-1111-1111-1111-111111111111'
const CO_B = '22222222-2222-2222-2222-222222222222'
const WH_A1 = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
const WH_B1 = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'

const members = [
  { user_id: 'owner-a', company_id: CO_A, role: 'owner', is_active: true },
  { user_id: 'admin-a', company_id: CO_A, role: 'admin', is_active: true },
  { user_id: 'mgr-a', company_id: CO_A, role: 'manager', is_active: true },
  { user_id: 'viewer-a', company_id: CO_A, role: 'viewer', is_active: true },
  { user_id: 'owner-b', company_id: CO_B, role: 'owner', is_active: true },
  { user_id: 'admin-b', company_id: CO_B, role: 'admin', is_active: true },
  { user_id: 'mgr-b', company_id: CO_B, role: 'manager', is_active: true },
  { user_id: 'inactive-a', company_id: CO_A, role: 'admin', is_active: false },
]

const warehouseMembers = [
  { user_id: 'owner-a', warehouse_id: WH_A1 },
  { user_id: 'admin-a', warehouse_id: WH_A1 },
  { user_id: 'mgr-a', warehouse_id: WH_A1 },
  { user_id: 'owner-b', warehouse_id: WH_B1 },
  { user_id: 'admin-b', warehouse_id: WH_B1 },
  { user_id: 'mgr-b', warehouse_id: WH_B1 },
]

const employees = [
  { id: 'emp-a1', company_id: CO_A, warehouse_id: WH_A1, emp_code: 'E001' },
  { id: 'emp-a2', company_id: CO_A, warehouse_id: WH_A1, emp_code: 'E002' },
  { id: 'emp-b1', company_id: CO_B, warehouse_id: WH_B1, emp_code: 'E001' }, // same code, different tenant OK
]

function filterEmployeesForAdmin(adminCompanyId: string | null, isPlatform: boolean) {
  if (isPlatform) return employees
  if (!adminCompanyId) return []
  return employees.filter(e => e.company_id === adminCompanyId)
}

function mockQuery(rows: Array<{ company_id: string }>) {
  return {
    _eq: null as string | null,
    eq(col: string, val: string) {
      if (col === 'company_id') this._eq = val
      return this
    },
    run() {
      if (!this._eq) return rows
      return rows.filter(r => r.company_id === this._eq)
    },
  }
}

describe('Phase 1 two-company isolation', () => {
  describe('positive: same-company visibility', () => {
    it('owner-a sees only company A team', () => {
      const ids = userIdsSharingCompanies('owner-a', [CO_A], members, false)
      expect(ids.has('admin-a')).toBe(true)
      expect(ids.has('mgr-a')).toBe(true)
      expect(ids.has('viewer-a')).toBe(true)
      expect(ids.has('owner-b')).toBe(false)
      expect(ids.has('admin-b')).toBe(false)
      expect(ids.has('inactive-a')).toBe(false)
    })

    it('manager-b sees only company B team', () => {
      const ids = userIdsSharingCompanies('mgr-b', [CO_B], members, false)
      expect([...ids].sort()).toEqual(['admin-b', 'mgr-b', 'owner-b'])
    })

    it('admin-a employees list excludes company B', () => {
      const rows = filterEmployeesForAdmin(CO_A, false)
      expect(rows.map(r => r.id).sort()).toEqual(['emp-a1', 'emp-a2'])
      expect(rows.every(r => r.company_id === CO_A)).toBe(true)
    })

    it('applyCompanyFilter scopes query to company', () => {
      const q = mockQuery([
        { company_id: CO_A },
        { company_id: CO_B },
        { company_id: CO_A },
      ])
      applyCompanyFilter(q, CO_A, false)
      expect(q.run()).toEqual([{ company_id: CO_A }, { company_id: CO_A }])
    })

    it('emp_code collision across tenants is allowed at app layer', () => {
      const a = employees.filter(e => e.company_id === CO_A && e.emp_code === 'E001')
      const b = employees.filter(e => e.company_id === CO_B && e.emp_code === 'E001')
      expect(a).toHaveLength(1)
      expect(b).toHaveLength(1)
      expect(a[0].id).not.toBe(b[0].id)
    })
  })

  describe('negative: cross-tenant denied', () => {
    it('rejects X-Company-Id for foreign company', () => {
      expect(resolveRequestedCompanyId(CO_B, [CO_A], false).ok).toBe(false)
      expect(resolveRequestedCompanyId(CO_A, [CO_B], false).ok).toBe(false)
    })

    it('warehouse-share filter must not leak company B when only WH_A1 assigned', () => {
      const ids = userIdsSharingWarehouses('admin-a', [WH_A1], warehouseMembers, false)
      expect(ids.has('owner-b')).toBe(false)
      expect(ids.has('admin-b')).toBe(false)
      expect(ids.has('admin-a')).toBe(true)
    })

    it('manager cannot assign owner / admin roles', () => {
      expect(canAssignRole('manager', 'owner')).toBe(false)
      expect(canAssignRole('manager', 'admin')).toBe(false)
      expect(canAssignRole('manager', 'viewer')).toBe(true)
    })

    it('company APIs forbid platform role promotion', () => {
      expect(isForbiddenPlatformRoleAssignment('super_admin')).toBe(true)
      expect(canAssignRole('owner', 'super_admin')).toBe(false)
    })

    it('TENANT_MODE fail-closed never returns legacy on missing table', () => {
      expect(interpretCompanyTableError('relation "company_members" does not exist', true)).toBe('fail')
      expect(interpretCompanyTableError('Could not find the table', true)).toBe('fail')
    })

    it('empty company context yields empty employee set (not global)', () => {
      expect(filterEmployeesForAdmin(null, false)).toEqual([])
    })
  })

  describe('role matrix smoke', () => {
    const roles: Array<{ id: string; role: string; company: string }> = [
      { id: 'owner-a', role: 'owner', company: CO_A },
      { id: 'admin-a', role: 'admin', company: CO_A },
      { id: 'mgr-a', role: 'manager', company: CO_A },
      { id: 'viewer-a', role: 'viewer', company: CO_A },
      { id: 'owner-b', role: 'owner', company: CO_B },
    ]

    for (const actor of roles) {
      it(`${actor.role}@${actor.company.slice(0, 8)} cannot see other company team`, () => {
        const ids = userIdsSharingCompanies(actor.id, [actor.company], members, false)
        for (const other of members) {
          if (other.company_id !== actor.company || other.is_active === false) {
            expect(ids.has(other.user_id)).toBe(false)
          }
        }
      })
    }
  })

  describe('platform admin exception', () => {
    it('platform admin may select any company id', () => {
      expect(resolveRequestedCompanyId(CO_B, [], true)).toEqual({ ok: true, companyId: CO_B })
    })

    it('canAccessAllWarehouses only for is_super_admin', () => {
      const platform: AdminUser = {
        id: 'plat',
        role: 'super_admin',
        is_super_admin: true,
        warehouse_ids: [],
        company_ids: [],
        company_id: null,
        company_role: null,
        permissions: [],
      }
      const tenantAdmin: AdminUser = {
        id: 'admin-a',
        role: 'admin',
        is_super_admin: false,
        warehouse_ids: [WH_A1],
        company_ids: [CO_A],
        company_id: CO_A,
        company_role: 'admin',
        permissions: [],
      }
      expect(canAccessAllWarehouses(platform)).toBe(true)
      expect(canAccessAllWarehouses({ ...platform, company_id: CO_A })).toBe(true)
      expect(canAccessAllWarehouses(tenantAdmin)).toBe(false)
    })

    it('restricts selected-company warehouse access even for platform admins', () => {
      const platformInA: AdminUser = {
        id: 'plat',
        role: 'super_admin',
        is_super_admin: true,
        warehouse_ids: [WH_A1],
        company_ids: [],
        company_id: CO_A,
        company_role: null,
        permissions: [],
      }
      expect(warehouseAllowedForAdmin(platformInA, WH_A1)).toBe(true)
      expect(warehouseAllowedForAdmin(platformInA, WH_B1)).toBe(false)
    })
  })
})
