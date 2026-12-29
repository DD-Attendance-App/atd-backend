/**
 * Local-only: ephemeral PostgreSQL 17 through v13, then v16.
 * Does not use production, staging, or caller-provided database URLs.
 */
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkBinaries, withCluster } from '../phase2b/lib/ephemeral-cluster.mjs'
import { readInputs } from '../phase2b/lib/inputs.mjs'
import { fixture } from '../phase2b/lib/compatibility.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const migrationsDir = path.resolve(__dirname, '../../../migrations')
const passed = []
const pass = (name) => { passed.push(name); console.log('PASS', name) }

function readMigration(rel) {
  return fs.readFileSync(path.join(migrationsDir, rel), 'utf8').replace(/\r\n/g, '\n')
}

async function productionBaseline(db, files) {
  const applyFile = name => db.query(files[name])
  await applyFile('auth')
  await applyFile('v1')
  for (const name of ['v4', 'v5', 'v6']) await applyFile(name)
  await applyFile('legacy')
  await applyFile('control')
  await applyFile('v7')
  await db.query(readMigration('v7b-pre-override-fk-bridge.sql'))
  await applyFile('v7b')
  await applyFile('tenants')
}

async function main() {
  for (const k of Object.keys(process.env)) {
    if (/^(PG|DATABASE_URL|SUPABASE|POSTGRES|PHASE2B)/i.test(k)) delete process.env[k]
  }
  checkBinaries()
  const files = readInputs()
  const pg = await import('pg')
  const Client = pg.Client ?? pg.default?.Client

  await withCluster(async (cluster) => {
    const dbName = 'v16_' + randomBytes(10).toString('hex')
    const admin = new Client({
      host: '127.0.0.1', port: cluster.port, user: cluster.user,
      password: cluster.password, database: 'postgres', ssl: false,
    })
    await admin.connect()
    await admin.query('CREATE DATABASE ' + dbName + ' TEMPLATE template0')
    await admin.end()

    const db = new Client({
      host: '127.0.0.1', port: cluster.port, user: cluster.user,
      password: cluster.password, database: dbName, ssl: false,
    })
    await db.connect()
    try {
      await productionBaseline(db, files)
      pass('Production-like baseline')
      await db.query(readMigration('v7c-payroll-divisor.sql'))
      await db.query(readMigration('v8-payroll-atomic-upsert.sql'))
      await db.query(readMigration('v8b-attendance-record-shape.sql'))
      await fixture(db)
      for (const name of [
        'v9-phase2b-attendance-payroll-safety.sql',
        'v10-phase1-attendance-automation.sql',
        'v11-phase1-scheduler-holidays.sql',
        'v12-phase2-workforce-management.sql',
        'v12b-phase2-workforce-hardening.sql',
        'v13-phase3-professional-payroll.sql',
        'v16-profile-avatars.sql',
      ]) {
        console.log('>>', name)
        await db.query(readMigration(name))
      }
      pass('v7c through v13 then v16 applied')

      const cols = await db.query(`
        SELECT table_name, column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND column_name = 'avatar_storage_path'
          AND table_name IN ('user_profiles', 'employees')
        ORDER BY table_name
      `)
      assert.deepEqual(cols.rows.map(r => r.table_name), ['employees', 'user_profiles'])
      pass('Avatar columns exist on user_profiles and employees')

      const version = await db.query(
        `SELECT 1 FROM public.atd_schema_version WHERE version = 'v16-profile-avatars'`,
      )
      assert.equal(version.rowCount, 1)
      pass('v16 recorded in atd_schema_version')

      await assert.rejects(db.query(readMigration('v16-profile-avatars.sql')), /already applied/)
      pass('v16 refuses a second apply')
    } finally {
      await db.end()
    }
  })

  console.log('V16 VALIDATION DONE:', passed.length, 'checks on disposable PG17.')
}

main().catch(e => {
  console.error('FAILED', e.code || '', String(e.message).slice(0, 800))
  if (e.where) console.error(String(e.where).slice(0, 300))
  process.exitCode = 1
})
