import type { Permission } from '../lib/permissions.js'

export type AdminUser = {
  id: string
  email?: string
  role: string
  display_name?: string | null
  is_super_admin: boolean
  permissions: Permission[]
  /** Empty for platform admin or no memberships. Else only these warehouses. */
  warehouse_ids: string[]
  /** Company memberships (empty when TENANT_MODE off / not migrated). */
  company_ids: string[]
  /** Active company for this request (from X-Company-Id or sole membership). */
  company_id: string | null
  company_role: string | null
  /** Supabase Auth assurance level from the access token (`aal1` / `aal2`). */
  aal?: string | null
}

export type EmployeeUser = {
  id: string
  emp_code: string
  name: string
  role: 'employee'
  company_id?: string | null
  warehouse_id?: string | null
}

declare module 'fastify' {
  interface FastifyRequest {
    admin?: AdminUser
    employee?: EmployeeUser
  }
}
