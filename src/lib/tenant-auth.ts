/** Pure authorization helpers — unit-tested without DB. */

export type TeamMembership = {
  user_id: string
  warehouse_id: string
}

export type CompanyMembership = {
  user_id: string
  company_id: string
  role: string
  is_active?: boolean
}

/** P0 temporary: users who share at least one warehouse with the caller. */
export function userIdsSharingWarehouses(
  callerId: string,
  callerWarehouseIds: string[],
  memberships: TeamMembership[],
  isPlatformAdmin: boolean,
): Set<string> {
  const allowed = new Set<string>([callerId])
  if (isPlatformAdmin) {
    for (const m of memberships) allowed.add(m.user_id)
    return allowed
  }
  const mine = new Set(callerWarehouseIds)
  for (const m of memberships) {
    if (mine.has(m.warehouse_id)) allowed.add(m.user_id)
  }
  return allowed
}

/** Phase 1: users who share at least one company with the caller. */
export function userIdsSharingCompanies(
  callerId: string,
  callerCompanyIds: string[],
  memberships: CompanyMembership[],
  isPlatformAdmin: boolean,
): Set<string> {
  const allowed = new Set<string>([callerId])
  if (isPlatformAdmin) {
    for (const m of memberships) {
      if (m.is_active !== false) allowed.add(m.user_id)
    }
    return allowed
  }
  const mine = new Set(callerCompanyIds)
  for (const m of memberships) {
    if (m.is_active === false) continue
    if (mine.has(m.company_id)) allowed.add(m.user_id)
  }
  return allowed
}

const COMPANY_ROLES = new Set(['admin', 'manager', 'viewer', 'owner', 'hr_manager', 'employee'])

/** Company team APIs must never accept platform elevation. */
export function isForbiddenPlatformRoleAssignment(role: string): boolean {
  return role === 'super_admin' || role === 'platform_super_admin'
}

export function isAllowedCompanyProfileRole(role: string): boolean {
  return COMPANY_ROLES.has(role) && !isForbiddenPlatformRoleAssignment(role)
}

/** Role rank for "cannot assign higher than self" (higher number = more privilege). */
const ROLE_RANK: Record<string, number> = {
  viewer: 1,
  employee: 2,
  manager: 3,
  hr_manager: 4,
  admin: 5,
  owner: 6,
}

export function canAssignRole(actorRole: string, targetRole: string): boolean {
  if (isForbiddenPlatformRoleAssignment(targetRole)) return false
  const a = ROLE_RANK[actorRole] ?? 0
  const t = ROLE_RANK[targetRole] ?? 99
  return a > 0 && t > 0 && t <= a
}

export function resolveRequestedCompanyId(
  requestedHeader: string | undefined,
  membershipCompanyIds: string[],
  isPlatformAdmin: boolean,
): { ok: true; companyId: string | null } | { ok: false; reason: string } {
  const requested = (requestedHeader ?? '').trim()
  const allowed = new Set(membershipCompanyIds)

  if (isPlatformAdmin) {
    if (requested) return { ok: true, companyId: requested }
    if (membershipCompanyIds.length === 1) return { ok: true, companyId: membershipCompanyIds[0] }
    return { ok: true, companyId: null }
  }

  if (requested) {
    if (!allowed.has(requested)) {
      return { ok: false, reason: 'Forbidden — not a member of this company' }
    }
    return { ok: true, companyId: requested }
  }

  if (membershipCompanyIds.length === 1) {
    return { ok: true, companyId: membershipCompanyIds[0] }
  }
  return { ok: true, companyId: null }
}

/**
 * TENANT_MODE fail-closed rules for company table lookup errors.
 * legacyAllowed=false → never treat missing table as unrestricted access.
 */
export function interpretCompanyTableError(
  message: string,
  tenantMode: boolean,
): 'legacy' | 'fail' {
  const missing = /relation .* does not exist|Could not find the table/i.test(message)
  if (missing && !tenantMode) return 'legacy'
  return 'fail'
}
