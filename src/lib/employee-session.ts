import { env } from '../config.js'
import { getDb } from '../db/supabase.js'

export function missingEmpTokenVersion(message: string) {
  return /emp_token_version/i.test(message)
}

/**
 * Session invalidation scope: logout, PIN change, archive, and reactivation
 * increment employees.emp_token_version. Every device holding an older `ver`
 * is rejected. Refresh cannot restore a revoked version.
 *
 * After the v17 column exists, unversioned tokens are rejected.
 * A missing column is accepted only when TENANT_MODE is off (legacy P0).
 */
export function employeeTokenVersionMatches(
  payloadVer: number | undefined,
  stored: number | null | undefined,
  columnPresent: boolean,
) {
  if (!columnPresent) return !env.TENANT_MODE
  if (payloadVer == null || !Number.isInteger(payloadVer)) return false
  return payloadVer === (stored ?? 1)
}

export async function loadEmployeeTokenVersion(empId: string): Promise<{
  present: boolean
  version: number
  error?: string
}> {
  const { data, error } = await getDb()
    .from('employees')
    .select('emp_token_version')
    .eq('id', empId)
    .maybeSingle()
  if (error && missingEmpTokenVersion(error.message)) {
    if (env.TENANT_MODE) {
      return { present: false, version: 1, error: 'Employee session revocation requires schema version v17.' }
    }
    return { present: false, version: 1 }
  }
  if (error) return { present: true, version: 1, error: error.message }
  return { present: true, version: Number(data?.emp_token_version ?? 1) || 1 }
}

export async function applyEmployeeChangeAndRevoke(
  empId: string,
  companyId: string | null | undefined,
  patch: Record<string, unknown>,
  revoke: boolean,
) {
  const rpc = await getDb().rpc('apply_employee_change_and_revoke_v1', {
    p_employee_id: empId,
    p_company_id: companyId ?? null,
    p_patch: patch,
    p_revoke: revoke,
  })
  if (!rpc.error && rpc.data) return { data: rpc.data as Record<string, unknown> }
  if (rpc.error && /apply_employee_change_and_revoke_v1|function .* does not exist|PGRST202/i.test(rpc.error.message)) {
    return { error: 'Employee changes require the paired v24 migration.' }
  }
  if (rpc.error && /Employee not found/i.test(rpc.error.message)) return { error: 'Not found', status: 404 }
  return { error: rpc.error?.message ?? 'Employee change could not be confirmed.' }
}

export async function bumpEmployeeTokenVersion(empId: string) {
  const rpc = await getDb().rpc('bump_employee_token_version_v1', { p_employee_id: empId })
  if (!rpc.error && rpc.data != null) {
    const version = Number(rpc.data)
    if (!Number.isInteger(version) || version < 1) {
      return { present: true, version: 1, error: 'Could not revoke employee sessions.' }
    }
    return { present: true, version }
  }
  if (rpc.error && /bump_employee_token_version_v1|function .* does not exist|PGRST202/i.test(rpc.error.message)) {
    if (env.TENANT_MODE) {
      return { present: false, version: 1, error: 'Employee session revocation requires the paired v20 migration.' }
    }
  } else if (rpc.error) {
    return { present: true, version: 1, error: rpc.error.message }
  }

  const current = await loadEmployeeTokenVersion(empId)
  if (!current.present || current.error) return current
  return { present: true, version: current.version, error: 'Atomic session revocation is unavailable.' }
}
