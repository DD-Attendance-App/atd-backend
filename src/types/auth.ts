import type { Permission } from '../lib/permissions.js'

export type AdminUser = {
  id: string
  email?: string
  role: string
  display_name?: string | null
  is_super_admin: boolean
  permissions: Permission[]
  /** Empty = unrestricted (legacy admin / no memberships). Else only these warehouses. */
  warehouse_ids: string[]
}

export type EmployeeUser = {
  id: string
  emp_code: string
  name: string
  role: 'employee'
}

declare module 'fastify' {
  interface FastifyRequest {
    admin?: AdminUser
    employee?: EmployeeUser
  }
}
