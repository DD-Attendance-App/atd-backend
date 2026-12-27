/** Company-scoped permission role (P1 / ORG-04). Platform super_admin unchanged. */
export function effectiveAdminRole(admin: {
  is_super_admin?: boolean
  role: string
  company_role?: string | null
}): string {
  if (admin.is_super_admin || admin.role === 'super_admin') return 'super_admin'
  const cr = admin.company_role?.trim()
  if (cr) return cr === 'owner' ? 'admin' : cr
  return admin.role
}