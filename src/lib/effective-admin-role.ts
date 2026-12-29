/**
 * Company-scoped permission role.
 * Platform super_admin is unchanged for platform identity, but tenant
 * permissions still require a selected company and never fall back to the
 * global profile role.
 */
export function effectiveAdminRole(admin: {
  is_super_admin?: boolean
  role: string
  company_role?: string | null
  company_id?: string | null
}, opts?: { tenantMode?: boolean }): string {
  if (admin.is_super_admin || admin.role === 'super_admin') return 'super_admin'
  const cr = admin.company_role?.trim()
  if (cr) return cr === 'owner' ? 'admin' : cr
  if (opts?.tenantMode) return ''
  return admin.role
}
