/**
 * Execute 01-readonly-production-audit.sql against disposable embedded PostgreSQL schemas.
 * Run from atd-backend: node docs/database-audit/sql/tests/run-audit-scenarios.mjs
 */
import EmbeddedPostgres from 'embedded-postgres'
import pg from 'pg'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execSync } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const auditSqlPath = resolve(here, '..', '01-readonly-production-audit.sql')
const auditSql = readFileSync(auditSqlPath, 'utf8')

const scenarios = [
  { id: 'legacy', fixture: '01-legacy.sql' },
  { id: 'hybrid', fixture: '02-hybrid.sql' },
  { id: 'partial_v7', fixture: '03-partial-v7.sql' },
  { id: 'full_v7', fixture: '04-full-v7.sql' },
  { id: 'edge_ambiguous', fixture: '05-edge-ambiguous.sql' },
]

const results = []

function stopStrayPostgres() {
  if (process.platform === 'win32') {
    try {
      execSync('powershell -NoProfile -Command "Get-Process -Name postgres -ErrorAction SilentlyContinue | Stop-Process -Force"', {
        stdio: 'ignore',
      })
    } catch {
      /* none running */
    }
  }
}

for (let i = 0; i < scenarios.length; i++) {
  stopStrayPostgres()
  const { id, fixture } = scenarios[i]
  const port = 15432 + i
  const dataDir = resolve(here, '.pgdata', id)
  rmSync(dataDir, { recursive: true, force: true })

  const ep = new EmbeddedPostgres({
    databaseDir: dataDir,
    user: 'postgres',
    password: 'postgres',
    port,
    persistent: false,
  })

  const started = Date.now()
  let status = 'ok'
  let error = null
  let auditMeta = null
  let inferred = null
  let ambiguousCount = null
  let readOnly = null

  let client
  try {
    await ep.initialise()
    await ep.start()
    client = new pg.Client({
      user: 'postgres',
      password: 'postgres',
      host: 'localhost',
      port,
      database: 'postgres',
    })
    await client.connect()
    await client.query("SET client_encoding TO 'UTF8'")
    const fixtureSql = readFileSync(resolve(here, 'fixtures', fixture), 'utf8')
    await client.query(fixtureSql)
    const raw = await client.query(auditSql)
    const res = Array.isArray(raw) ? raw[raw.length - 1] : raw
    if (!res?.rows?.[0]) {
      throw new Error(`audit returned no rows (statements=${Array.isArray(raw) ? raw.length : 1})`)
    }
    const row = res.rows[0]
    const json = JSON.parse(row.attivro_audit_json)
    auditMeta = json.audit_meta
    inferred = json.schema_mode_inferred?.inferred_profile ?? null
    ambiguousCount = json.warehouse_company_mapping_ambiguity?.ambiguous_warehouses?.length
    if (ambiguousCount === undefined && json.warehouse_company_mapping_ambiguity?.summary) {
      ambiguousCount = json.warehouse_company_mapping_ambiguity.summary.warehouses_multiple_candidate_companies
    }
    readOnly = row.transaction_read_only_actual
    if (auditMeta?.audit_version !== '2026-12-18.3') {
      throw new Error(`unexpected audit_version: ${auditMeta?.audit_version}`)
    }
  } catch (e) {
    status = 'fail'
    error = String(e.message || e)
  } finally {
    try {
      await client?.end()
    } catch {
      /* ignore */
    }
    try {
      await ep.stop()
    } catch {
      /* ignore */
    }
  }

  results.push({
    scenario: id,
    fixture,
    status,
    duration_ms: Date.now() - started,
    audit_version: auditMeta?.audit_version ?? null,
    inferred_profile: inferred,
    transaction_read_only_actual: readOnly,
    ambiguous_signal: ambiguousCount ?? null,
    error,
  })
  console.log(JSON.stringify(results[results.length - 1]))
}

const outPath = resolve(here, 'AUDIT_V2026-12-18-3_TEST_RESULTS.json')
writeFileSync(outPath, `${JSON.stringify({ ran_at: new Date().toISOString(), results }, null, 2)}\n`)

const failed = results.filter((r) => r.status !== 'ok')
process.exit(failed.length ? 1 : 0)