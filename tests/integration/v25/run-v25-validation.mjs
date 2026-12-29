/**
 * Local-only: ephemeral PostgreSQL 17 expense operation idempotency.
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
import { A, B, e1, eB } from '../phase2b/lib/cases.mjs'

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

const TRIP_KEY = '11111111-1111-4111-8111-111111111111'
const TRIP_KEY_2 = '22222222-2222-4222-8222-222222222222'
const FUND_KEY = '33333333-3333-4333-8333-333333333333'
const PROOF_KEY = '44444444-4444-4444-8444-444444444444'

async function createTrip(db, key, title = 'Site visit', company = A, employee = e1) {
  const fingerprint = JSON.stringify({ title, employee, company })
  const res = await db.query(
    `SELECT public.create_expense_trip_idempotent_v1(
      $1::uuid, $2, $3, $4::uuid, 'qc', $5, NULL, '2026-12-29', NULL, NULL, 'Admin', true
    ) AS row`,
    [company, key, fingerprint, employee, title],
  )
  return res.rows[0].row
}

async function createFund(db, tripId, key, amount = 500) {
  const fingerprint = JSON.stringify({ tripId, amount, key })
  const res = await db.query(
    `SELECT public.create_expense_fund_idempotent_v1(
      $1::uuid, $2, $3, $4::uuid, $5, '2026-12-29', 'Admin', NULL, 'cash', NULL, NULL, $6
    ) AS row`,
    [A, key, fingerprint, tripId, amount, TRIP_KEY],
  )
  return res.rows[0].row
}

async function main() {
  for (const k of Object.keys(process.env)) {
    if (/^(PG|DATABASE_URL|SUPABASE|POSTGRES|PHASE2B)/i.test(k)) delete process.env[k]
  }
  checkBinaries()
  const files = readInputs()

  await withCluster(async (cluster) => {
    const db = await openDb(cluster, 'v25_')
    try {
      await productionBaseline(db, files)
      for (const name of [
        'v7c-payroll-divisor.sql',
        'v8-payroll-atomic-upsert.sql',
        'v8b-attendance-record-shape.sql',
      ]) await db.query(readMigration(name))
      await fixture(db)
      for (const name of [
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
      ]) {
        console.log('>>', name)
        await db.query(readMigration(name))
      }
      pass('v25 applied after v24')

      const firstTrip = await createTrip(db, TRIP_KEY)
      const retryTrip = await createTrip(db, TRIP_KEY)
      assert.equal(firstTrip.trip.id, retryTrip.trip.id)
      const tripCount = await db.query(`SELECT count(*)::int AS n FROM expense_trips WHERE company_id = $1`, [A])
      assert.equal(tripCount.rows[0].n, 1)
      pass('Lost trip creation response retry returns the existing trip')

      const firstFund = await createFund(db, firstTrip.trip.id, FUND_KEY)
      const retryFund = await createFund(db, firstTrip.trip.id, FUND_KEY)
      assert.equal(firstFund.fund.id, retryFund.fund.id)
      const fundCount = await db.query(`SELECT count(*)::int AS n FROM expense_funds WHERE trip_id = $1`, [firstTrip.trip.id])
      assert.equal(fundCount.rows[0].n, 1)
      pass('Lost fund entry response retry returns the existing fund')

      await db.query(
        `SELECT public.begin_expense_proof_v1($1::uuid, $2, $3, $4::uuid, $5)`,
        [A, PROOF_KEY, 'proof-fingerprint', firstTrip.trip.id, TRIP_KEY],
      )
      const proofResult = { url: 'u', name: 'proof.png', storage_ref: 'storage://expense-proofs/proof' }
      await db.query(
        `SELECT public.complete_expense_proof_v1($1::uuid, $2, $3, $4::jsonb)`,
        [A, PROOF_KEY, 'proof-fingerprint', JSON.stringify(proofResult)],
      )
      const proofRetry = await db.query(
        `SELECT public.begin_expense_proof_v1($1::uuid, $2, $3, $4::uuid, $5) AS row`,
        [A, PROOF_KEY, 'proof-fingerprint', firstTrip.trip.id, TRIP_KEY],
      )
      assert.equal(proofRetry.rows[0].row.status, 'completed')
      assert.equal(proofRetry.rows[0].row.result.storage_ref, proofResult.storage_ref)
      pass('Lost proof upload response retry returns the completed proof result')

      await assert.rejects(
        db.query(
          `SELECT public.create_expense_trip_idempotent_v1(
            $1::uuid, $2, $3, $4::uuid, 'qc', 'Other title', NULL, '2026-12-29', NULL, NULL, 'Admin', true
          )`,
          [A, TRIP_KEY, JSON.stringify({ title: 'Other title' }), e1],
        ),
        /Operation identifier was reused with different input/,
      )
      pass('Conflicting operation input is rejected')

      const secondTrip = await createTrip(db, TRIP_KEY_2)
      assert.notEqual(secondTrip.trip.id, firstTrip.trip.id)
      const twoTrips = await db.query(`SELECT count(*)::int AS n FROM expense_trips WHERE company_id = $1`, [A])
      assert.equal(twoTrips.rows[0].n, 2)
      pass('Two legitimate separate transactions create two trips')

      const recoverable = await db.query(
        `SELECT public.list_recoverable_expense_operations_v1($1::uuid) AS row`,
        [A],
      )
      const listed = recoverable.rows[0].row
      assert.ok(Array.isArray(listed))
      assert.ok(listed.some(op => op.operation_key === TRIP_KEY_2 && op.expects_fund))
      pass('Cleared client state can list the incomplete trip operation')

      const otherCompany = await createTrip(db, TRIP_KEY, 'Site visit', B, eB)
      assert.ok(otherCompany.trip.id)
      const scoped = await db.query(
        `SELECT count(*)::int AS n FROM expense_operations WHERE company_id = $1 AND operation_key = $2`,
        [A, TRIP_KEY],
      )
      assert.equal(scoped.rows[0].n, 1)
      pass('Operation records stay scoped to the correct company')
    } finally {
      await db.end()
    }

    const concurrentDb = await openDb(cluster, 'v25c_')
    try {
      await productionBaseline(concurrentDb, files)
      for (const name of [
        'v7c-payroll-divisor.sql',
        'v8-payroll-atomic-upsert.sql',
        'v8b-attendance-record-shape.sql',
      ]) await concurrentDb.query(readMigration(name))
      await fixture(concurrentDb)
      for (const name of [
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
      ]) await concurrentDb.query(readMigration(name))

      const pg = await import('pg')
      const Client = pg.Client ?? pg.default?.Client
      const second = new Client({
        host: '127.0.0.1', port: cluster.port, user: cluster.user,
        password: cluster.password, database: concurrentDb.database, ssl: false,
      })
      await second.connect()
      try {
        const fingerprint = JSON.stringify({ title: 'Site visit', employee: e1, company: A })
        const sql = `SELECT public.create_expense_trip_idempotent_v1(
          $1::uuid, $2, $3, $4::uuid, 'qc', 'Site visit', NULL, '2026-12-29', NULL, NULL, 'Admin', true
        ) AS row`
        const results = await Promise.all([
          concurrentDb.query(sql, [A, TRIP_KEY, fingerprint, e1]),
          second.query(sql, [A, TRIP_KEY, fingerprint, e1]),
        ])
        assert.equal(results[0].rows[0].row.trip.id, results[1].rows[0].row.trip.id)
        const count = await concurrentDb.query(`SELECT count(*)::int AS n FROM expense_trips WHERE company_id = $1`, [A])
        assert.equal(count.rows[0].n, 1)
        pass('Concurrent duplicate trip submissions return one trip')
      } finally {
        await second.end()
      }
    } finally {
      await concurrentDb.end()
    }

    const rollbackDb = await openDb(cluster, 'v25r_')
    try {
      await productionBaseline(rollbackDb, files)
      for (const name of [
        'v7c-payroll-divisor.sql',
        'v8-payroll-atomic-upsert.sql',
        'v8b-attendance-record-shape.sql',
      ]) await rollbackDb.query(readMigration(name))
      await fixture(rollbackDb)
      for (const name of [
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
      ]) await rollbackDb.query(readMigration(name))

      await rollbackDb.query(`
        CREATE OR REPLACE FUNCTION public.fail_expense_trip() RETURNS trigger
        LANGUAGE plpgsql AS $$
        BEGIN
          RAISE EXCEPTION 'forced trip failure';
        END
        $$;
        CREATE TRIGGER trg_fail_expense_trip
          BEFORE INSERT ON public.expense_trips
          FOR EACH ROW EXECUTE FUNCTION public.fail_expense_trip();
      `)
      await assert.rejects(createTrip(rollbackDb, TRIP_KEY), /forced trip failure/)
      const afterFail = await rollbackDb.query(`SELECT count(*)::int AS n FROM expense_trips`)
      assert.equal(afterFail.rows[0].n, 0)
      const opAfterFail = await rollbackDb.query(`SELECT count(*)::int AS n FROM expense_operations`)
      assert.equal(opAfterFail.rows[0].n, 0)
      await rollbackDb.query(`DROP TRIGGER trg_fail_expense_trip ON public.expense_trips`)
      const retried = await createTrip(rollbackDb, TRIP_KEY)
      assert.ok(retried.trip.id)
      pass('Database rollback leaves no trip or operation row, and retry succeeds')
    } finally {
      await rollbackDb.end()
    }
  })

  console.log('V25 VALIDATION DONE:', passed.length, 'checks on disposable PG17.')
}

main().catch(e => {
  console.error('FAILED', e.code || '', String(e.message).slice(0, 800))
  if (e.where) console.error(String(e.where).slice(0, 300))
  process.exitCode = 1
})
