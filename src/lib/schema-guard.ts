import { env } from '../config.js'
import { getDb } from '../db/supabase.js'

export type SchemaGuardResult =
  | { ok: true; versions: string[] }
  | { ok: false; reason: string; versions: string[] }

/**
 * P1-C13: Detect schema/config inconsistency.
 * - TENANT_MODE=true requires v7 (+ preferably v7b) in atd_schema_version
 * - Missing env must not silently disable tenant security once schema is migrated
 */
export async function checkTenantSchemaGuard(): Promise<SchemaGuardResult> {
  const db = getDb()
  const { data, error } = await db.from('atd_schema_version').select('version')

  if (error) {
    const missing = /relation .* does not exist|Could not find the table/i.test(error.message)
    if (missing) {
      if (env.TENANT_MODE) {
        return {
          ok: false,
          reason: 'TENANT_MODE=true but atd_schema_version missing (v7 not applied)',
          versions: [],
        }
      }
      return { ok: true, versions: [] }
    }
    if (env.TENANT_MODE) {
      return { ok: false, reason: `Schema version lookup failed: ${error.message}`, versions: [] }
    }
    return { ok: true, versions: [] }
  }

  const versions = (data ?? []).map(r => r.version as string)
  const hasV7 = versions.includes('v7')

  if (env.TENANT_MODE && !hasV7) {
    return {
      ok: false,
      reason: 'TENANT_MODE=true requires schema version v7',
      versions,
    }
  }

  // Migrated DB with TENANT_MODE accidentally false — fail closed in production
  if (hasV7 && !env.TENANT_MODE && env.NODE_ENV === 'production') {
    return {
      ok: false,
      reason:
        'Database has v7 tenant schema but TENANT_MODE is not true. Refusing insecure legacy auth in production.',
      versions,
    }
  }

  return { ok: true, versions }
}

export async function assertTenantSchemaOrThrow(): Promise<void> {
  const result = await checkTenantSchemaGuard()
  if (!result.ok) {
    throw new Error(`Tenant schema guard: ${result.reason}`)
  }
}
