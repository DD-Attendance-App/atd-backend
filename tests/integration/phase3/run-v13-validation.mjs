/**
 * Disposable PG17: v13 phase3 column smoke on v12 chain.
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
const pass = (n) => { passed.push(n); console.log('PASS', n) }

function readMigration(rel) {
  return fs.readFileSync(path.join(migrationsDir, rel), 'utf8').replace(/\r\n/g, '\n')
}

async function productionBaseline(db, files) {
  const apply = name => db.query(files[name])
  await apply('auth'); await apply('v1')
  for (const n of ['v4', 'v5', 'v6']) await apply(n)
  await apply('legacy'); await apply('control'); await apply('v7')
  await db.query(readMigration('v7b-pre-override-fk-bridge.sql'))
  await apply('v7b'); await apply('tenants')
}

async function main() {
  checkBinaries()
  const files = readInputs()
  const pg = await import('pg')
  const Client = pg.Client ?? pg.default?.Client

  await withCluster(async (cluster) => {
    const dbName = 'phase3_' + randomBytes(8).toString('hex')
    const admin = new Client({
      host: '127.0.0.1', port: cluster.port, user: cluster.user,
      password: cluster.password, database: 'postgres', ssl: false,
    })
    await admin.connect()
    await admin.query(`CREATE DATABASE ${dbName} TEMPLATE template0`)
    await admin.end()

    const db = new Client({
      host: '127.0.0.1', port: cluster.port, user: cluster.user,
      password: cluster.password, database: dbName, ssl: false,
    })
    await db.connect()
    await productionBaseline(db, files)
    await db.query(readMigration('v7c-payroll-divisor.sql'))
    await db.query(readMigration('v8-payroll-atomic-upsert.sql'))
    await db.query(readMigration('v8b-attendance-record-shape.sql'))
    await fixture(db)
    for (const m of [
      'v9-phase2b-attendance-payroll-safety.sql', 'v10-phase1-attendance-automation.sql',
      'v11-phase1-scheduler-holidays.sql', 'v12-phase2-workforce-management.sql',
      'v12b-phase2-workforce-hardening.sql', 'v13-phase3-professional-payroll.sql',
    ]) {
      await db.query(readMigration(m))
    }
    pass('Applied through v13')

    const cols = await db.query(`SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'employees'
      AND column_name IN ('exit_date', 'last_working_day')`)
    assert.equal(cols.rowCount, 2)
    pass('Employee exit columns present')

    const audit = await db.query(`SELECT to_regclass('public.tenant_audit_log') AS t`)
    assert.ok(audit.rows[0].t)
    pass('tenant_audit_log exists')

    const payslipCol = await db.query(`SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'monthly_salary' AND column_name = 'payslip_snapshot'`)
    assert.equal(payslipCol.rowCount, 1)
    pass('Payslip snapshot column on monthly_salary')

    await db.end()
  })

  console.log('V13 VALIDATION DONE:', passed.length)
}

main().catch(e => {
  console.error('FAILED', e.message)
  process.exitCode = 1
})