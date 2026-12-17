/** Company-scoped roles assignable via team APIs (never platform). */
export const COMPANY_PROFILE_ROLES = ['admin', 'manager', 'viewer'] as const
export type CompanyProfileRole = (typeof COMPANY_PROFILE_ROLES)[number]

export const WAREHOUSE_MEMBER_ROLES = ['owner', 'admin', 'manager', 'viewer'] as const
export type WarehouseMemberRole = (typeof WAREHOUSE_MEMBER_ROLES)[number]

/** Planned RBAC matrix roles (Phase 1+). */
export const PLANNED_ROLES = [
  'platform_super_admin',
  'company_owner',
  'company_admin',
  'hr_manager',
  'manager',
  'employee',
  'viewer',
] as const

export function isCompanyProfileRole(role: string): role is CompanyProfileRole {
  return (COMPANY_PROFILE_ROLES as readonly string[]).includes(role)
}

export function isPlatformRole(role: string, isSuperAdminFlag?: boolean): boolean {
  return Boolean(isSuperAdminFlag) || role === 'super_admin' || role === 'platform_super_admin'
}

/** P1-C01: legacy → company role mapping (never escalate; warehouse owner ≠ company owner). */
export function roleRank(role: string): number {
  switch ((role || '').toLowerCase()) {
    case 'viewer': return 1
    case 'employee': return 2
    case 'manager': return 3
    case 'hr_manager': return 4
    case 'admin': return 5
    case 'owner': return 6
    default: return 0
  }
}

export function mapWarehouseRoleToCompany(whRole: string): string {
  switch ((whRole || '').toLowerCase()) {
    case 'owner': return 'admin'
    case 'admin': return 'admin'
    case 'manager': return 'manager'
    case 'viewer': return 'viewer'
    default: return 'viewer'
  }
}

export function mapProfileRoleToCompany(profileRole: string, isPlatform: boolean): string {
  if (isPlatform || profileRole === 'super_admin') return 'admin'
  switch ((profileRole || '').toLowerCase()) {
    case 'admin': return 'admin'
    case 'manager': return 'manager'
    case 'viewer': return 'viewer'
    case 'employee': return 'employee'
    default: return 'viewer'
  }
}

export function leastPrivilegeRole(a: string, b: string): string {
  return roleRank(a) <= roleRank(b) ? a : b
}

export function mapLegacyUserToCompanyRole(opts: {
  profileRole: string | null
  isPlatform: boolean
  warehouseRoles: string[]
  isVerifiedOwner: boolean
}): { role: string; ambiguous: boolean; reason?: string } {
  if (opts.isVerifiedOwner) {
    return { role: 'owner', ambiguous: false }
  }
  const whMapped = (opts.warehouseRoles.length
    ? opts.warehouseRoles.map(mapWarehouseRoleToCompany)
    : ['viewer']
  ).sort((x, y) => roleRank(y) - roleRank(x))[0]
  const profileMapped = mapProfileRoleToCompany(opts.profileRole ?? 'viewer', opts.isPlatform)
  const role = leastPrivilegeRole(profileMapped, whMapped)
  const ambiguous = roleRank(profileMapped) !== roleRank(whMapped)
  return {
    role: role === 'owner' ? 'admin' : role,
    ambiguous,
    reason: ambiguous
      ? `ambiguous: profile→${profileMapped} warehouse→${whMapped}; chose ${role}`
      : undefined,
  }
}
