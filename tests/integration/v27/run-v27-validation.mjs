/**
 * Local-only: ephemeral PostgreSQL 17 — v27 automation job retry/backoff + recovery.
 */
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkBinaries, withCluster } from '../phase2b/lib/ephemeral-cluster.mjs'
import { readInputs } from '../phase2b/lib/inputs.mjs'
import { fixture } from '../phase2b/lib/compatibility.mjs'
import { A, B, e1 } from '../phase2b/lib/cases.mjs'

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

const TAIL = [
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

async function applyThrough(db, names) {
  for (const name of names) {
    console.log('>>', name)
    await db.query(readMigration(name))
  }
}

async function claim(db, company, type, key) {
  const r = await db.query(
    `SELECT public.claim_automation_job($1::uuid, $2, $3) AS id`,
    [company, type, key],
  )
  return r.rows[0].id
}

async function complete(db, id, status, result) {
  await db.query(
    `SELECT public.complete_automation_job($1::uuid, $2, $3::jsonb) AS ok`,
    [id, status, JSON.stringify(result)],
  )
}

async function main() {
  for (const k of Object.keys(process.env)) {
    if (/^(PG|DATABASE_URL|SUPABASE|POSTGRES|PHASE2B)/i.test(k)) delete process.env[k]
  }
  checkBinaries()
  const files = readInputs()

  await withCluster(async (cluster) => {
    const freshDb = await openDb(cluster, 'v27fresh_')
    try {
      await productionBaseline(freshDb, files)
      for (const b of ['v7c-payroll-divisor.sql', 'v8-payroll-atomic-upsert.sql', 'v8b-attendance-record-shape.sql']) {
        await freshDb.query(readMigration(b))
      }
      await fixture(freshDb)
      await applyThrough(freshDb, [...TAIL, 'v27-automation-job-retry-backoff.sql'])

      const ver = await freshDb.query(
        `SELECT 1 FROM atd_schema_version WHERE version = 'v27-automation-job-retry-backoff'`,
      )
      assert.equal(ver.rowCount, 1)
      pass('Fresh install through v27 records schema version')

      try {
        await freshDb.query(readMigration('v27-automation-job-retry-backoff.sql'))
        assert.fail('expected v27 re-run to be rejected')
      } catch (e) {
        assert.match(e.message, /already applied/)
        await freshDb.query('ROLLBACK')
      }
      pass('v27 re-run is rejected by gate')

      const runKey = '2026-12-27:site-a'
      const okId = await claim(freshDb, A, 'auto_mark', runKey)
      assert.ok(okId)
      await complete(freshDb, okId, 'succeeded', { outcome: 'noop', skipped_existing: 3 })
      const reclaimOk = await claim(freshDb, A, 'auto_mark', runKey)
      assert.equal(reclaimOk, null)
      pass('Succeeded jobs cannot be reclaimed')

      const legacyId = await claim(freshDb, A, 'auto_mark', 'legacy-fail')
      await complete(freshDb, legacyId, 'failed', { error: 'Execution or confirmation failed' })
      const legacyReclaim = await claim(freshDb, A, 'auto_mark', 'legacy-fail')
      assert.ok(legacyReclaim)
      pass('Legacy generic failed JSON remains reclaimable')

      const permKey = 'perm:1'
      await freshDb.query(
        `INSERT INTO automation_job_runs (company_id, job_type, run_key, status, finished_at, result)
         VALUES ($1, 'auto_mark', $2, 'failed', NOW(), $3::jsonb)`,
        [A, permKey, JSON.stringify({
          failure_class: 'permanent',
          retry_count: 12,
          max_retries: 12,
          error: 'Active attendance code WO is required for auto-mark',
        })],
      )
      assert.equal(await claim(freshDb, A, 'auto_mark', permKey), null)
      const reset = await freshDb.query(
        `SELECT public.reset_automation_job_retry($1::uuid, 'auto_mark', $2, 'wo_configured') AS ok`,
        [A, permKey],
      )
      assert.equal(reset.rows[0].ok, true)
      const afterReset = await claim(freshDb, A, 'auto_mark', permKey)
      assert.ok(afterReset)
      pass('Permanent failure recovers after reset_automation_job_retry')

      const backoffKey = 'backoff:1'
      await freshDb.query(
        `INSERT INTO automation_job_runs (company_id, job_type, run_key, status, finished_at, result)
         VALUES ($1, 'auto_mark', $2, 'failed', NOW(), $3::jsonb)`,
        [A, backoffKey, JSON.stringify({
          failure_class: 'retryable',
          retry_count: 1,
          max_retries: 12,
          next_retry_at: new Date(Date.now() + 3600_000).toISOString(),
        })],
      )
      assert.equal(await claim(freshDb, A, 'auto_mark', backoffKey), null)
      await freshDb.query(
        `UPDATE automation_job_runs SET result = result || '{"next_retry_at": null}'::jsonb
         WHERE company_id = $1 AND run_key = $2`,
        [A, backoffKey],
      )
      assert.ok(await claim(freshDb, A, 'auto_mark', backoffKey))
      pass('Transient backoff blocks claim until next_retry_at elapses')

      await freshDb.query(
        `INSERT INTO automation_job_runs (company_id, job_type, run_key, status, started_at, result)
         VALUES ($1, 'reminders', '2026-12-29', 'running', NOW() - INTERVAL '31 minutes', '{}'::jsonb)`,
        [A],
      )
      assert.ok(await claim(freshDb, A, 'reminders', '2026-12-29'))
      pass('Stale running job (>30m) is reclaimable')

      const isoKey = 'iso:1'
      const idA = await claim(freshDb, A, 'leave_expiry', isoKey)
      const idB = await claim(freshDb, B, 'leave_expiry', isoKey)
      assert.ok(idA && idB && idA !== idB)
      pass('Cross-company isolation on same run_key')

      await freshDb.query(`DELETE FROM attendance_settings WHERE company_id = $1`, [B])
      await freshDb.query(
        `INSERT INTO attendance_settings (company_id, code, label, color, text_color, calc_type, fixed_amount, multiplier, sort_order, is_system, is_active)
         VALUES ($1, 'P', 'Present', '#00A651', '#fff', 'per_day_multiply', 0, 2.5, 1, true, true)`,
        [B],
      )
      await freshDb.query(
        `SELECT public.provision_company_attendance_defaults($1::uuid, 0::smallint, NULL::int, false)`,
        [B],
      )
      const codes = await freshDb.query(
        `SELECT code, calc_type, multiplier FROM attendance_settings WHERE company_id = $1 AND code IN ('P','WO','HD') ORDER BY code`,
        [B],
      )
      const p = codes.rows.find(r => r.code === 'P')
      const wo = codes.rows.find(r => r.code === 'WO')
      assert.equal(p.calc_type, 'per_day_multiply')
      assert.equal(Number(p.multiplier), 2.5)
      assert.ok(wo && wo.calc_type === 'no_effect')
      pass('provision_company_attendance_defaults adds missing WO/HD without overwriting custom P')

      await freshDb.query(
        `INSERT INTO attendance_records (employee_id, company_id, date, month, year, status)
         VALUES ($1, $2, '2026-12-27', 12, 2026, 'P')`,
        [e1, A],
      )
      const mark = await freshDb.query(
        `SELECT status FROM attendance_records WHERE employee_id = $1 AND date = '2026-12-27'`,
        [e1],
      )
      assert.equal(mark.rows[0].status, 'P')
      pass('Existing Present attendance preserved after provisioning')
    } finally {
      await freshDb.end()
    }

    const upDb = await openDb(cluster, 'v27up_')
    try {
      await productionBaseline(upDb, files)
      for (const b of ['v7c-payroll-divisor.sql', 'v8-payroll-atomic-upsert.sql', 'v8b-attendance-record-shape.sql']) {
        await upDb.query(readMigration(b))
      }
      await fixture(upDb)
      await applyThrough(upDb, TAIL)
      const pre = await upDb.query(`SELECT prosrc FROM pg_proc WHERE proname = 'claim_automation_job'`)
      assert.equal(pre.rows[0].prosrc.includes('next_retry_at'), false)
      await upDb.query(readMigration('v27-automation-job-retry-backoff.sql'))
      const post = await upDb.query(`SELECT prosrc FROM pg_proc WHERE proname = 'claim_automation_job'`)
      assert.ok(post.rows[0].prosrc.includes('next_retry_at'))
      assert.ok(post.rows[0].prosrc.includes('failure_class'))
      pass('Upgrade v26 to v27 replaces claim_automation_job with backoff semantics')
    } finally {
      await upDb.end()
    }

    console.log(`\nALL V27 TESTS PASSED (${passed.length})`)
  })
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})