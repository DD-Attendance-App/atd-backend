/**
 * Local-only: ephemeral PostgreSQL 17 payroll advance operation idempotency (v26).
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkBinaries, withCluster } from '../phase2b/lib/ephemeral-cluster.mjs'
import { readInputs } from '../phase2b/lib/inputs.mjs'
import { fixture } from '../phase2b/lib/compatibility.mjs'
import { A, B, e1, e2, eB } from '../phase2b/lib/cases.mjs'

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

async function openDb(cluster, prefix) {
  const pg = await import('pg')
  const Client = pg.Client ?? pg.default?.Client
  const dbName = prefix + randomBytes(10).toString('hex')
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
  return db
}

const OP_KEY = '11111111-1111-4111-8111-111111111111'
const OP_KEY_2 = '22222222-2222-4222-8222-222222222222'

function advanceFingerprint(amount = 500) {
  return JSON.stringify({
    employee_id: e1,
    amount,
    date: '2026-12-30',
    description: null,
    deduct_month: 12,
    deduct_year: 2026,
  })
}

async function createAdvance(db, key, amount = 500, fingerprint = advanceFingerprint(amount)) {
  const res = await db.query(
    `SELECT public.create_advance_payment_idempotent_v1(
      $1::uuid, $2, $3, $4::uuid, $5, '2026-12-30'::date, NULL, 12, 2026
    ) AS row`,
    [A, key, fingerprint, e1, amount],
  )
  return res.rows[0].row
}

async function applyThroughV26(db, upgrade = false) {
  const tail = [
    'v9-phase2b-attendance-payroll-safety.sql',
    'v10-phase1-attendance-automation.sql',
    'v11-phase1-scheduler-holidays.sql',
    'v12-phase2-workforce-management.sql',
    'v12b-phase2-workforce-hardening.sql',
    'v13-phase3-professional-payroll.sql',
    'v14-attendance-calendar-reminders.sql',
    'v15-finalized-payroll-lock.sql',
    'v16-profile-avatars.sql',
    'v17-employee-session-revocation.sql',
    'v18-finalized-payroll-reopen.sql',
    'v18b-payroll-reopen-revision-required.sql',
    'v19-profile-column-grants.sql',
    'v20-employee-session-atomic.sql',
    'v21-holiday-import-defaults.sql',
    'v22-notification-delivery.sql',
    'v23-platform-mfa-audit.sql',
    'v24-employee-change-revoke.sql',
    'v25-expense-operation-idempotency.sql',
    'v26-advance-operation-idempotency.sql',
  ]
  for (const name of tail) {
    if (upgrade && name.startsWith('v26-')) break
    console.log('>>', name)
    await db.query(readMigration(name))
  }
}

async function main() {
  for (const k of Object.keys(process.env)) {
    if (/^(PG|DATABASE_URL|SUPABASE|POSTGRES|PHASE2B)/i.test(k)) delete process.env[k]
  }
  checkBinaries()
  const files = readInputs()

  await withCluster(async (cluster) => {
    const upgradeDb = await openDb(cluster, 'v26up_')
    try {
      await productionBaseline(upgradeDb, files)
      await upgradeDb.query(readMigration('v7c-payroll-divisor.sql'))
      await upgradeDb.query(readMigration('v8-payroll-atomic-upsert.sql'))
      await upgradeDb.query(readMigration('v8b-attendance-record-shape.sql'))
      await fixture(upgradeDb)
      await applyThroughV26(upgradeDb, true)
      const historical = await upgradeDb.query(
        `INSERT INTO advance_payments (employee_id, company_id, amount, date, deduct_month, deduct_year)
         VALUES ($1, $2, 250, '2026-11-15', 11, 2026) RETURNING *`,
        [e1, A],
      )
      const migration = readMigration('v26-advance-operation-idempotency.sql')
      await upgradeDb.query(migration)
      await assert.rejects(upgradeDb.query(migration), /already applied/)
      await upgradeDb.query('ROLLBACK')
      const legacy = await upgradeDb.query('SELECT * FROM advance_payments WHERE id = $1', [historical.rows[0].id])
      assert.deepEqual(legacy.rows, historical.rows)
      pass('v25 upgrade to v26 preserves historical advance_payments rows')
    } finally {
      await upgradeDb.end()
    }

    const db = await openDb(cluster, 'v26_')
    try {
      await productionBaseline(db, files)
      for (const name of [
        'v7c-payroll-divisor.sql',
        'v8-payroll-atomic-upsert.sql',
        'v8b-attendance-record-shape.sql',
      ]) await db.query(readMigration(name))
      await fixture(db)
      await applyThroughV26(db)

      const first = await createAdvance(db, OP_KEY)
      const retry = await createAdvance(db, OP_KEY)
      assert.equal(first.advance.id, retry.advance.id)
      const count = await db.query(`SELECT count(*)::int AS n FROM advance_payments WHERE company_id = $1`, [A])
      assert.equal(count.rows[0].n, 1)
      pass('Lost advance response retry returns the existing advance')

      const sameAmountOtherKey = await createAdvance(db, OP_KEY_2, 500, advanceFingerprint(500))
      assert.notEqual(sameAmountOtherKey.advance.id, first.advance.id)
      const two = await db.query(`SELECT count(*)::int AS n FROM advance_payments WHERE company_id = $1`, [A])
      assert.equal(two.rows[0].n, 2)
      pass('Two legitimate identical advances with separate operation keys create two rows')

      await assert.rejects(
        createAdvance(db, OP_KEY, 999, advanceFingerprint(999)),
        /Operation identifier was reused with different input/,
      )
      pass('Conflicting fingerprint for the same operation key is rejected')

      const lookup = await db.query(
        `SELECT public.lookup_payroll_advance_operations_v1($1::uuid, $2::uuid, $3) AS row`,
        [A, e1, advanceFingerprint(500)],
      )
      assert.ok(Array.isArray(lookup.rows[0].row))
      assert.ok(lookup.rows[0].row.length >= 2)
      pass('Server-side lookup finds operations after client state loss')

      const list = async (company, employee) => (await db.query(
        'SELECT public.list_recoverable_payroll_operations_v1($1,$2) AS row', [company, employee],
      )).rows[0].row
      const recovered = await list(A, e1)
      assert.deepEqual(new Set(recovered.map(op => op.advance_id)), new Set([first.advance.id, sameAmountOtherKey.advance.id]))
      assert.ok(recovered.every(op => op.status === 'completed' && op.result.advance.id === op.advance_id))
      assert.deepEqual(await list(A, e2), [])
      assert.deepEqual(await list(B, e1), [])
      for (const [company, employee] of [[B, e1], [A, e2]]) {
        const other = await db.query('SELECT public.lookup_payroll_advance_operations_v1($1,$2,$3) AS row',
          [company, employee, advanceFingerprint(500)])
        assert.deepEqual(other.rows[0].row, [])
      }
      await assert.rejects(db.query(
        "SELECT public.create_advance_payment_idempotent_v1($1,'outside','fp',$2,500,'2026-12-30',NULL,12,2026)",
        [B, e1],
      ), error => error.code === 'PT403')
      pass('Completed advances are discoverable only in the correct company and employee scope')

      await db.query(`INSERT INTO payroll_operations (company_id, employee_id, workflow, operation_key, request_fingerprint, status)
        VALUES ($1, $2, 'advance_create', 'pending-key', 'pending-fp', 'pending'),
               ($1, $2, 'advance_create', 'failed-key', 'failed-fp', 'failed')`, [A, e2])
      assert.deepEqual((await list(A, e2)).map(op => op.status).sort(), ['failed', 'pending'])
      pass('Pending and failed payments remain recoverable')

      const CONC_KEY = '33333333-3333-4333-8333-333333333333'
      const fp = advanceFingerprint(700)
      const pg = await import('pg')
      const Pool = pg.Pool ?? pg.default?.Pool
      const pool = new Pool({
        host: '127.0.0.1', port: cluster.port, user: cluster.user,
        password: cluster.password, database: db.database, ssl: false, max: 12,
      })
      try {
        const sql = `SELECT public.create_advance_payment_idempotent_v1(
          $1::uuid, $2, $3, $4::uuid, $5, '2026-12-30'::date, NULL, 12, 2026
        ) AS row`
        const results = await Promise.all(
          Array.from({ length: 12 }, () => pool.query(sql, [A, CONC_KEY, fp, e1, 700])),
        )
        const ids = new Set(results.map(r => r.rows[0].row.advance.id))
        assert.equal(ids.size, 1)
        const concCount = await db.query(`SELECT count(*)::int AS n FROM advance_payments WHERE id = $1`, [results[0].rows[0].row.advance.id])
        assert.equal(concCount.rows[0].n, 1)
        pass('Twelve concurrent requests with the same operation key create one advance')
      } finally {
        await pool.end()
      }
      const removed = await createAdvance(db, 'removed-key', 800)
      await db.query('DELETE FROM advance_payments WHERE id=$1', [removed.advance.id])
      assert.ok(!(await list(A, e1)).some(op => op.operation_key === 'removed-key'))
      const deletedLookup = await db.query(
        'SELECT public.lookup_payroll_advance_operations_v1($1,$2,$3) AS row', [A, e1, advanceFingerprint(800)],
      )
      assert.deepEqual(deletedLookup.rows[0].row, [])
      pass('Removed advances are excluded from recovery')

      const frontend = path.resolve(__dirname, '../../../../atd-frontend')
      const ui = spawnSync(process.execPath, [
        'node_modules/vitest/vitest.mjs', 'run', 'src/pages/admin/advance-postgres.runtime.test.tsx',
      ], {
        cwd: frontend,
        env: { ...process.env, ATTIVRO_V26_TEST: JSON.stringify({
          user: cluster.user, password: cluster.password, port: cluster.port, database: db.database,
          web: { company: A, employee: e1 }, android: { company: B, employee: eB },
        }) },
        timeout: 90000,
        stdio: 'inherit',
      })
      assert.equal(ui.status, 0, 'Web/mobile pay-sheet acceptance failed')
      pass('Web and Android pay sheets verified against disposable v26 RPCs')
    } finally {
      await db.end()
    }
  })

  console.log('SUMMARY', passed.length, 'checks passed')
}

main().catch(err => {
  console.error(err)
  process.exit(1)
})
