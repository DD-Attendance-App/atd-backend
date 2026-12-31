import { env } from '../config.js'
import { getDb } from '../db/supabase.js'
import { checkPayrollSchemaCapabilities } from './schema-capabilities.js'
import { checkTenantSchemaGuard } from './schema-guard.js'

const DB_TIMEOUT_MS = 3_000

export type ReadinessReport = {
  ok: boolean
  revision: string | null
  revision_ok: boolean
  db: { ok: boolean; reason?: string }
  schema: {
    ok: boolean
    reason?: string
    versions?: string[]
    capabilities?: {
      v25_expense_idempotency: boolean
      v26_advance_idempotency: boolean
    }
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), ms)
    promise
      .then(v => { clearTimeout(timer); resolve(v) })
      .catch(e => { clearTimeout(timer); reject(e) })
  })
}

async function pingDatabase(): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) {
    return { ok: false, reason: 'database_not_configured' }
  }
  try {
    await withTimeout(
      (async () => {
        const { error } = await getDb().from('atd_schema_version').select('version').limit(1)
        if (error) {
          const missing = /relation .* does not exist|Could not find the table/i.test(error.message)
          if (missing && !env.TENANT_MODE) return
          if (missing) throw new Error('schema_version_table_missing')
          throw new Error('schema_version_unavailable')
        }
      })(),
      DB_TIMEOUT_MS,
    )
    return { ok: true }
  } catch (e) {
    const reason = e instanceof Error ? e.message : 'database_unreachable'
    return { ok: false, reason: reason === 'timeout' ? 'database_timeout' : reason }
  }
}

/** Bounded read-only readiness used by deployment health checks. */
export async function collectReadiness(expectedRevision?: string | null): Promise<ReadinessReport> {
  const revision = env.DEPLOY_REVISION?.trim() || null
  const revision_ok = !expectedRevision
    ? true
    : Boolean(revision && revision === expectedRevision.trim())

  const db = await pingDatabase()
  let schema: ReadinessReport['schema'] = { ok: true }
  if (db.ok) {
    const guard = await withTimeout(checkTenantSchemaGuard(), DB_TIMEOUT_MS).catch(() => ({
      ok: false as const,
      reason: 'schema_check_timeout',
      versions: [] as string[],
    }))
    if (!guard.ok) {
      schema = { ok: false, reason: guard.reason, versions: guard.versions }
    } else {
      const versions = guard.versions ?? []
      if (env.NODE_ENV === 'production') {
        const caps = checkPayrollSchemaCapabilities(versions)
        schema = {
          ok: caps.ok,
          reason: caps.reason,
          versions,
          capabilities: {
            v25_expense_idempotency: caps.v25_expense_idempotency,
            v26_advance_idempotency: caps.v26_advance_idempotency,
          },
        }
      } else {
        schema = { ok: true, versions }
      }
    }
  } else {
    schema = { ok: false, reason: 'skipped_db_unreachable' }
  }

  const ok = revision_ok && db.ok && schema.ok
  return {
    ok,
    revision,
    revision_ok,
    db: db.ok ? { ok: true } : { ok: false, reason: db.reason },
    schema,
  }
}