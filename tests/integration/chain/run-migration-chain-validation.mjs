/**
 * Local-only: ephemeral PostgreSQL 17 migration chain through v17.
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
import { A, e1 } from '../phase2b/lib/cases.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const migrationsDir = path.resolve(__dirname, '../../../migrations')
const passed = []
const pass = (name) => { passed.push(name); console.log('PASS', name) }

const NUMBERED = [
  'v4-track-record-expenses.sql',
  'v5-expense-payment-proofs.sql',
  'v6-employee-archive.sql',
  'v7-companies-tenant-foundation.sql',
  'v7-storage-security.sql',
  'v7b-tenant-hardening.sql',
  'v7c-payroll-divisor.sql',
  'v8-payroll-atomic-upsert.sql',
  'v8b-attendance-record-shape.sql',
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
  'v27-automation-job-retry-backoff.sql',
  'v7b-pre-override-fk-bridge.sql',
]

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

async function applyThrough(db, names) {
  for (const name of names) {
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

  const present = fs.readdirSync(migrationsDir).filter(name => /^v\d/.test(name) && name.endsWith('.sql')).sort()
  assert.deepEqual(present, [...NUMBERED].sort())
  pass('Numbered migration inventory matches v4 through v27 plus the v7b, v8b, and v18b bridges')

  await withCluster(async (cluster) => {
    const db = await openDb(cluster, 'chain_')
    try {
      await productionBaseline(db, files)
      pass('Production-like baseline')
      await applyThrough(db, [
        'v7c-payroll-divisor.sql',
        'v8-payroll-atomic-upsert.sql',
      ])
      const freshShape = await db.query(`
        SELECT count(*)::int AS n FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'attendance_records'
          AND column_name IN ('ot_hours', 'notes', 'marked_by')
      `)
      assert.equal(freshShape.rows[0].n, 2)
      await assert.rejects(db.query(readMigration('v9-phase2b-attendance-payroll-safety.sql')), /marked_by \(found 2\)/)
      await db.query('ROLLBACK')
      pass('Fresh v1 through v8 still lacks marked_by, so v9 fails without the documented bridge')

      await db.query(
        `INSERT INTO attendance_records (employee_id, company_id, date, month, year, status, notes, ot_hours)
         VALUES ($1, $2, '2026-12-01', 12, 2026, 'P', 'legacy note', 1.5)`,
        [e1, A],
      )
      await applyThrough(db, ['v8b-attendance-record-shape.sql'])
      const preserved = await db.query(
        `SELECT notes, ot_hours, marked_by FROM attendance_records WHERE employee_id = $1 AND date = '2026-12-01'`,
        [e1],
      )
      assert.equal(preserved.rows[0].notes, 'legacy note')
      assert.equal(Number(preserved.rows[0].ot_hours), 1.5)
      assert.equal(preserved.rows[0].marked_by, null)
      pass('v8b preserves existing attendance rows and adds nullable marked_by')

      await fixture(db)
      await applyThrough(db, [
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
      ])
      pass('Clean upgrade from the v7b baseline through v26 without hidden application-schema fixture DDL')

      const versions = await db.query(`SELECT version FROM public.atd_schema_version ORDER BY version`)
      const recorded = versions.rows.map(row => row.version)
      for (const version of [
        'v13-phase3-professional-payroll',
        'v14-attendance-calendar-reminders',
        'v15-finalized-payroll-lock',
        'v16-profile-avatars',
        'v17-employee-session-revocation',
      ]) {
        assert.ok(recorded.includes(version), version)
      }
      pass('Schema version gates recorded v13 through v17')

      const storage = await db.query(`SELECT 1 FROM information_schema.schemata WHERE schema_name = 'storage'`)
      assert.equal(storage.rowCount, 0)
      pass('Isolated cluster has no storage schema; avatar bucket creation is not claimed')

      const avatarCols = await db.query(`
        SELECT table_name FROM information_schema.columns
        WHERE table_schema = 'public' AND column_name = 'avatar_storage_path'
          AND table_name IN ('user_profiles', 'employees')
      `)
      assert.equal(avatarCols.rowCount, 2)
      const tokenCol = await db.query(`
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'employees' AND column_name = 'emp_token_version'
      `)
      assert.equal(tokenCol.rowCount, 1)
      pass('v16 avatar columns and v17 session version exist')

      await db.query(
        `INSERT INTO monthly_salary (employee_id, company_id, year, month, is_finalized, payable_amount, paid_amount)
         VALUES ($1, $2, 2026, 11, true, 900, 0)`,
        [e1, A],
      )
      await assert.rejects(
        db.query(`UPDATE monthly_salary SET payable_amount = 1 WHERE employee_id = $1 AND year = 2026 AND month = 11`, [e1]),
        /Finalized payroll/,
      )
      await assert.rejects(
        db.query(`UPDATE monthly_salary SET is_finalized = false, payable_amount = 1 WHERE employee_id = $1 AND year = 2026 AND month = 11`, [e1]),
        /Finalized payroll/,
      )
      const locked = await db.query(
        `SELECT payable_amount, is_finalized FROM monthly_salary WHERE employee_id = $1 AND year = 2026 AND month = 11`,
        [e1],
      )
      assert.equal(Number(locked.rows[0].payable_amount), 900)
      assert.equal(locked.rows[0].is_finalized, true)
      pass('Combined reopen and amount change cannot alter a finalized payable')

      await assert.rejects(db.query(readMigration('v17-employee-session-revocation.sql')), /already applied/)
      await db.query('ROLLBACK')
      pass('v17 refuses a second apply')

      const beforePin = await db.query(`SELECT emp_token_version, login_pin FROM employees WHERE id = $1`, [e1])
      await db.query(
        `SELECT public.apply_employee_change_and_revoke_v1($1, $2, $3::jsonb, true)`,
        [e1, A, JSON.stringify({ login_pin: 'hashed-pin' })],
      )
      const afterPin = await db.query(`SELECT emp_token_version, login_pin FROM employees WHERE id = $1`, [e1])
      assert.equal(afterPin.rows[0].login_pin, 'hashed-pin')
      assert.equal(Number(afterPin.rows[0].emp_token_version), Number(beforePin.rows[0].emp_token_version) + 1)
      pass('v24 applies a PIN change and session bump together')

      await db.query(`
        CREATE OR REPLACE FUNCTION public.fail_employee_revoke() RETURNS trigger
        LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.emp_token_version IS DISTINCT FROM OLD.emp_token_version THEN
            RAISE EXCEPTION 'forced revoke failure';
          END IF;
          RETURN NEW;
        END
        $$;
        CREATE TRIGGER trg_fail_employee_revoke
          BEFORE UPDATE ON public.employees
          FOR EACH ROW EXECUTE FUNCTION public.fail_employee_revoke();
      `)
      await assert.rejects(
        db.query(
          `SELECT public.apply_employee_change_and_revoke_v1($1, $2, $3::jsonb, true)`,
          [e1, A, JSON.stringify({ is_active: false, archive_reason: 'archived', archived_at: '2026-12-29T00:00:00Z' })],
        ),
        /forced revoke failure/,
      )
      const afterFail = await db.query(`SELECT is_active, archive_reason, emp_token_version FROM employees WHERE id = $1`, [e1])
      assert.equal(afterFail.rows[0].is_active, true)
      assert.equal(afterFail.rows[0].archive_reason, null)
      assert.equal(Number(afterFail.rows[0].emp_token_version), Number(afterPin.rows[0].emp_token_version))
      await db.query(`DROP TRIGGER trg_fail_employee_revoke ON public.employees`)
      pass('v24 rolls back the employee change when session revocation fails')

      await db.query(readMigration('v10-phase1-attendance-automation.sql'))
      await db.query(readMigration('v11-phase1-scheduler-holidays.sql'))
      pass('v10 and v11 remain re-runnable and do not refuse a second apply')

      const recordedV25 = await db.query(
        `SELECT 1 FROM public.atd_schema_version WHERE version = 'v25-expense-operation-idempotency'`,
      )
      assert.equal(recordedV25.rowCount, 1)
      const recordedV26 = await db.query(
        `SELECT 1 FROM public.atd_schema_version WHERE version = 'v26-advance-operation-idempotency'`,
      )
      assert.equal(recordedV26.rowCount, 1)
      const advanceOp = await db.query(
        `SELECT proname FROM pg_proc WHERE proname = 'create_advance_payment_idempotent_v1'`,
      )
      assert.equal(advanceOp.rowCount, 1)
      pass('Fresh install recorded v18b, v25, and v26 advance idempotency')
    } finally {
      await db.end()
    }

    const upgradeDb = await openDb(cluster, 'chainv18b_')
    try {
      await productionBaseline(upgradeDb, files)
      await applyThrough(upgradeDb, [
        'v7c-payroll-divisor.sql',
        'v8-payroll-atomic-upsert.sql',
        'v8b-attendance-record-shape.sql',
      ])
      await fixture(upgradeDb)
      await applyThrough(upgradeDb, [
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
      ])
      await upgradeDb.query(`
        CREATE OR REPLACE FUNCTION public.reopen_payroll_month_v1(
          p_company_id uuid, p_employee_id uuid, p_month int, p_year int,
          p_reason text, p_expected_updated_at timestamptz, p_actor_user_id uuid, p_actor_label text
        ) RETURNS jsonb
        LANGUAGE plpgsql
        SECURITY DEFINER
        SET search_path = pg_catalog, public
        AS $$
        DECLARE
          existing public.monthly_salary%ROWTYPE;
          saved public.monthly_salary%ROWTYPE;
        BEGIN
          IF p_reason IS NULL OR length(btrim(p_reason)) = 0 THEN
            RAISE SQLSTATE 'PT400' USING MESSAGE = 'Reopening reason is required';
          END IF;
          SELECT * INTO existing FROM public.monthly_salary
            WHERE employee_id = p_employee_id AND company_id = p_company_id
              AND month = p_month AND year = p_year
            FOR UPDATE;
          IF p_expected_updated_at IS NOT NULL AND existing.updated_at IS DISTINCT FROM p_expected_updated_at THEN
            RAISE SQLSTATE 'PT409' USING MESSAGE = 'Payroll changed. Reload and try again.';
          END IF;
          UPDATE public.monthly_salary
            SET is_finalized = false, payroll_revision = coalesce(payroll_revision, 1) + 1, updated_at = now()
            WHERE employee_id = p_employee_id AND company_id = p_company_id
              AND month = p_month AND year = p_year
            RETURNING * INTO saved;
          RETURN to_jsonb(saved);
        END;
        $$;
      `)
      await upgradeDb.query(
        `INSERT INTO monthly_salary (employee_id, company_id, year, month, is_finalized, payable_amount, paid_amount, updated_at)
         VALUES ($1, $2, 2026, 9, true, 800, 0, '2026-09-30T00:00:00Z')`,
        [e1, A],
      )
      await upgradeDb.query(
        `SELECT public.reopen_payroll_month_v1($1, $2, 9, 2026, 'legacy', NULL, NULL, 'tester')`,
        [A, e1],
      )
      await assert.rejects(upgradeDb.query(readMigration('v18-finalized-payroll-reopen.sql')), /already applied/)
      await upgradeDb.query('ROLLBACK')
      await upgradeDb.query(readMigration('v18b-payroll-reopen-revision-required.sql'))
      await upgradeDb.query(
        `UPDATE monthly_salary SET is_finalized = true, updated_at = '2026-09-30T00:00:00Z'
         WHERE employee_id = $1 AND year = 2026 AND month = 9`,
        [e1],
      )
      await assert.rejects(
        upgradeDb.query(
          `SELECT public.reopen_payroll_month_v1($1, $2, 9, 2026, 'legacy', NULL, NULL, 'tester')`,
          [A, e1],
        ),
        /Expected payroll revision is required/,
      )
      pass('Older installed v18 definition is upgraded by v18b without replaying v18')
    } finally {
      await upgradeDb.end()
    }

    const failDb = await openDb(cluster, 'chainfail_')
    try {
      await productionBaseline(failDb, files)
      await applyThrough(failDb, ['v7c-payroll-divisor.sql', 'v8-payroll-atomic-upsert.sql'])
      await assert.rejects(failDb.query(readMigration('v15-finalized-payroll-lock.sql')), /v15 requires v13/)
      await failDb.query('ROLLBACK')
      const missing = await failDb.query(
        `SELECT 1 FROM public.atd_schema_version WHERE version = 'v15-finalized-payroll-lock'`,
      )
      assert.equal(missing.rowCount, 0)
      const trigger = await failDb.query(`
        SELECT 1 FROM pg_trigger WHERE tgname = 'trg_monthly_salary_finalized_lock'
      `)
      assert.equal(trigger.rowCount, 0)
      pass('Failed v15 apply leaves no version row or lock trigger')
    } finally {
      await failDb.end()
    }

    const legacyDb = await openDb(cluster, 'chainlegacy_')
    try {
      const applyFile = name => legacyDb.query(files[name])
      await applyFile('auth')
      await applyFile('v1')
      for (const name of ['v4', 'v5', 'v6']) await applyFile(name)
      await applyFile('legacy')
      await applyFile('control')
      await applyFile('v7')
      const fk = await legacyDb.query(`
        SELECT 1 FROM pg_constraint
        WHERE conname = 'employee_type_overrides_type_code_fkey'
      `)
      assert.equal(fk.rowCount, 1)
      await assert.rejects(legacyDb.query(readMigration('v7b-tenant-hardening.sql')), /attendance_settings_code|foreign key|cannot drop/i)
      await legacyDb.query('ROLLBACK')
      await legacyDb.query(readMigration('v7b-pre-override-fk-bridge.sql'))
      const gone = await legacyDb.query(`
        SELECT 1 FROM pg_constraint
        WHERE conname = 'employee_type_overrides_type_code_fkey'
      `)
      assert.equal(gone.rowCount, 0)
      await applyFile('v7b')
      pass('Populated legacy database keeps the original override FK until the documented bridge')
    } finally {
      await legacyDb.end()
    }
  })

  console.log('MIGRATION CHAIN VALIDATION DONE:', passed.length, 'checks on disposable PG17.')
}

main().catch(e => {
  console.error('FAILED', e.code || '', String(e.message).slice(0, 800))
  if (e.where) console.error(String(e.where).slice(0, 300))
  process.exitCode = 1
})
