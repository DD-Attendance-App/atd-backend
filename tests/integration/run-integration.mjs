/**
 * P1-C17 disposable Postgres integration runner.
 * Skips when INTEGRATION_DATABASE_URL is unset (does not touch remote staging/prod).
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const url = process.env.INTEGRATION_DATABASE_URL

if (!url) {
  console.log('SKIP: INTEGRATION_DATABASE_URL not set (disposable Postgres required)')
  process.exit(0)
}

let Client
try {
  ;({ Client } = (await import('pg')).default ?? (await import('pg')))
} catch {
  console.error('Missing dependency: npm i -D pg')
  process.exit(1)
}

const client = new Client({ connectionString: url })
await client.connect()

async function execFile(rel) {
  const sql = fs.readFileSync(path.join(__dirname, rel), 'utf8')
  console.log('>>', rel)
  await client.query(sql)
}

const migrationsDir = path.resolve(__dirname, '../../migrations')

async function execMigration(name) {
  const file = path.join(migrationsDir, name)
  const sql = fs.readFileSync(file, 'utf8')
  console.log('>> atd-backend/migrations/' + name)
  await client.query(sql)
}

async function reset() {
  await client.query('DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;')
  await client.query('DROP SCHEMA IF EXISTS auth CASCADE;')
  await execFile('sql/00-bootstrap-auth-stub.sql')
  await execFile('sql/01-legacy-baseline.sql')
  await execFile('sql/02-seed-legacy.sql')
}

try {
  // --- Abort without verified owner ---
  await reset()
  let aborted = false
  try {
    await execMigration('v7-companies-tenant-foundation.sql')
  } catch (e) {
    aborted = /P1-C02|atd_migration_control/i.test(String(e.message))
    console.log('abort-without-control:', aborted ? 'OK' : 'UNEXPECTED', String(e.message).split('\n')[0])
  }
  await client.query('ROLLBACK').catch(() => {})
  if (!aborted) throw new Error('Expected P1-C02 abort without atd_migration_control')

  // --- Happy path ---
  await reset()
  await client.query(`
    CREATE TABLE IF NOT EXISTS atd_migration_control (
      id INT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
      legacy_owner_user_id UUID NOT NULL,
      legacy_company_name TEXT NOT NULL DEFAULT 'Head Office',
      legacy_company_slug TEXT NOT NULL DEFAULT 'tenant-legacy-hq',
      ack_single_tenant BOOLEAN NOT NULL DEFAULT FALSE,
      ack_role_mapping BOOLEAN NOT NULL DEFAULT FALSE,
      verified_by TEXT,
      verified_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    INSERT INTO atd_migration_control (
      legacy_owner_user_id, ack_single_tenant, ack_role_mapping, verified_by
    ) VALUES (
      'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', TRUE, TRUE, 'integration@test'
    ) ON CONFLICT (id) DO UPDATE SET
      legacy_owner_user_id = EXCLUDED.legacy_owner_user_id,
      ack_single_tenant = TRUE,
      ack_role_mapping = TRUE,
      verified_by = EXCLUDED.verified_by;
  `)
  await execMigration('v7-companies-tenant-foundation.sql')
  await execFile('sql/03-post-v7-assertions.sql')
  await execMigration('v7b-tenant-hardening.sql')

  // leave_bonus tenant unique present after v7b
  const idx = await client.query(`
    SELECT 1 FROM pg_indexes
    WHERE tablename = 'leave_bonus_rules'
      AND indexname = 'uq_leave_bonus_rules_company_code'
  `)
  if (idx.rowCount < 1) throw new Error('P1-C10: missing uq_leave_bonus_rules_company_code')

  console.log('OK: integration assertions passed')
  process.exitCode = 0
} catch (e) {
  console.error('FAIL:', e.message)
  process.exitCode = 1
} finally {
  await client.end()
}
