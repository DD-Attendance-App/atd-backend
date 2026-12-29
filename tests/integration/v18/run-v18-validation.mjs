/**
 * Local-only: ephemeral PostgreSQL 17 through v18 payroll reopen.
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
    const dbName = 'v18_' + randomBytes(10).toString('hex')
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
        'v15-finalized-payroll-lock.sql',
        'v18-finalized-payroll-reopen.sql',
        'v18b-payroll-reopen-revision-required.sql',
      ]) {
        console.log('>>', name)
        await db.query(readMigration(name))
      }
      pass('v18 applied after v15, then v18b')

      await db.query(
        `INSERT INTO monthly_salary (employee_id, company_id, year, month, is_finalized, payable_amount, paid_amount, updated_at)
         VALUES ($1, $2, 2026, 10, true, 900, 0, '2026-10-31T00:00:00Z')`,
        [e1, A],
      )

      await assert.rejects(
        db.query(
          `UPDATE monthly_salary SET is_finalized = false, payable_amount = 1
           WHERE employee_id = $1 AND year = 2026 AND month = 10`,
          [e1],
        ),
        /Finalized payroll/,
      )
      pass('Combined reopen and amount change is rejected')

      await assert.rejects(
        db.query(
          `SELECT public.reopen_payroll_month_v1($1, $2, 10, 2026, '   ', '2026-10-31T00:00:00Z', NULL, 'tester')`,
          [A, e1],
        ),
        /Reopening reason is required/,
      )
      pass('Empty reopen reason is rejected')

      await assert.rejects(
        db.query(
          `SELECT public.reopen_payroll_month_v1($1, $2, 10, 2026, 'correction', NULL, NULL, 'tester')`,
          [A, e1],
        ),
        /Expected payroll revision is required/,
      )
      pass('Missing reopen revision is rejected')

      await assert.rejects(
        db.query(
          `SELECT public.reopen_payroll_month_v1($1, $2, 10, 2026, 'correction', '2026-10-30T00:00:00Z', NULL, 'tester')`,
          [A, e1],
        ),
        /Payroll changed/,
      )
      pass('Stale reopen is rejected')

      const opened = await db.query(
        `SELECT public.reopen_payroll_month_v1($1, $2, 10, 2026, 'correction', '2026-10-31T00:00:00Z', NULL, 'tester') AS row`,
        [A, e1],
      )
      assert.equal(opened.rows[0].row.is_finalized, false)
      assert.equal(Number(opened.rows[0].row.payable_amount), 900)
      const audit = await db.query(
        `SELECT action, metadata->>'reason' AS reason FROM tenant_audit_log
         WHERE company_id = $1 AND action = 'reopen'`,
        [A],
      )
      assert.equal(audit.rowCount, 1)
      assert.equal(audit.rows[0].reason, 'correction')
      pass('Authorized reopen keeps amounts and writes audit')

      await db.query(
        `UPDATE monthly_salary SET payable_amount = 850 WHERE employee_id = $1 AND year = 2026 AND month = 10`,
        [e1],
      )
      await db.query(
        `UPDATE monthly_salary SET is_finalized = true WHERE employee_id = $1 AND year = 2026 AND month = 10`,
        [e1],
      )
      pass('Corrected payroll can be finalized again')

      const beforeFail = await db.query(
        `SELECT updated_at::text AS updated_at, payable_amount, payslip_snapshot
         FROM monthly_salary WHERE employee_id = $1 AND year = 2026 AND month = 10`,
        [e1],
      )
      await db.query(`ALTER TABLE tenant_audit_log RENAME TO tenant_audit_log_hidden`)
      await assert.rejects(
        db.query(
          `SELECT public.reopen_payroll_month_v1($1, $2, 10, 2026, 'audit-fail', $3::timestamptz, NULL, 'tester')`,
          [A, e1, beforeFail.rows[0].updated_at],
        ),
        /tenant_audit_log/,
      )
      const stillLocked = await db.query(
        `SELECT is_finalized, payable_amount FROM monthly_salary WHERE employee_id = $1 AND year = 2026 AND month = 10`,
        [e1],
      )
      assert.equal(stillLocked.rows[0].is_finalized, true)
      assert.equal(Number(stillLocked.rows[0].payable_amount), Number(beforeFail.rows[0].payable_amount))
      pass('Audit failure rolls back reopen')

      await db.query(`ALTER TABLE tenant_audit_log_hidden RENAME TO tenant_audit_log`)
      await assert.rejects(
        db.query(
          `SELECT public.reopen_payroll_month_v1($1, $2, 10, 2026, 'wrong-company', $3::timestamptz, NULL, 'tester')`,
          ['00000000-0000-0000-0000-000000000099', e1, beforeFail.rows[0].updated_at],
        ),
        /Payroll month not found/,
      )
      const stillAfterWrongCompany = await db.query(
        `SELECT is_finalized FROM monthly_salary WHERE employee_id = $1 AND year = 2026 AND month = 10`,
        [e1],
      )
      assert.equal(stillAfterWrongCompany.rows[0].is_finalized, true)
      pass('Unauthorized company reopen is rejected')

      await db.query(
        `UPDATE monthly_salary SET payslip_snapshot = '{"locked":true}'::jsonb
         WHERE employee_id = $1 AND year = 2026 AND month = 10`,
        [e1],
      )
      await db.query(`
        CREATE OR REPLACE FUNCTION public.fail_snapshot_clear_v18()
        RETURNS trigger LANGUAGE plpgsql AS $fn$
        BEGIN
          IF OLD.payslip_snapshot IS NOT NULL AND NEW.payslip_snapshot IS NULL THEN
            RAISE EXCEPTION 'snapshot invalidation failed';
          END IF;
          RETURN NEW;
        END
        $fn$;
        CREATE TRIGGER fail_snapshot_clear_v18
          BEFORE UPDATE ON monthly_salary
          FOR EACH ROW EXECUTE FUNCTION public.fail_snapshot_clear_v18();
      `)
      const beforeSnapshot = await db.query(
        `SELECT updated_at::text AS updated_at FROM monthly_salary
         WHERE employee_id = $1 AND year = 2026 AND month = 10`,
        [e1],
      )
      await assert.rejects(
        db.query(
          `SELECT public.reopen_payroll_month_v1($1, $2, 10, 2026, 'snapshot-fail', $3::timestamptz, NULL, 'tester')`,
          [A, e1, beforeSnapshot.rows[0].updated_at],
        ),
        /snapshot invalidation failed/,
      )
      const afterSnapshotFail = await db.query(
        `SELECT is_finalized, payable_amount, payslip_snapshot FROM monthly_salary
         WHERE employee_id = $1 AND year = 2026 AND month = 10`,
        [e1],
      )
      assert.equal(afterSnapshotFail.rows[0].is_finalized, true)
      assert.equal(Number(afterSnapshotFail.rows[0].payable_amount), Number(beforeFail.rows[0].payable_amount))
      assert.equal(afterSnapshotFail.rows[0].payslip_snapshot.locked, true)
      await db.query(`DROP TRIGGER fail_snapshot_clear_v18 ON monthly_salary`)
      pass('Snapshot failure rolls back reopen')

      const beforeConcurrent = await db.query(
        `SELECT updated_at::text AS updated_at FROM monthly_salary
         WHERE employee_id = $1 AND year = 2026 AND month = 10`,
        [e1],
      )
      const second = new Client({
        host: '127.0.0.1', port: cluster.port, user: cluster.user,
        password: cluster.password, database: dbName, ssl: false,
      })
      await second.connect()
      try {
        const results = await Promise.allSettled([
          db.query(
            `SELECT public.reopen_payroll_month_v1($1, $2, 10, 2026, 'concurrent-a', $3::timestamptz, NULL, 'tester')`,
            [A, e1, beforeConcurrent.rows[0].updated_at],
          ),
          second.query(
            `SELECT public.reopen_payroll_month_v1($1, $2, 10, 2026, 'concurrent-b', $3::timestamptz, NULL, 'tester')`,
            [A, e1, beforeConcurrent.rows[0].updated_at],
          ),
        ])
        const fulfilled = results.filter((r) => r.status === 'fulfilled')
        const rejected = results.filter((r) => r.status === 'rejected')
        assert.equal(fulfilled.length, 1)
        assert.equal(rejected.length, 1)
        assert.match(String(rejected[0].reason?.message || rejected[0].reason), /Payroll (changed|is not finalized)/)
      } finally {
        await second.end()
      }
      const afterConcurrent = await db.query(
        `SELECT is_finalized, payable_amount FROM monthly_salary WHERE employee_id = $1 AND year = 2026 AND month = 10`,
        [e1],
      )
      assert.equal(afterConcurrent.rows[0].is_finalized, false)
      assert.equal(Number(afterConcurrent.rows[0].payable_amount), Number(beforeFail.rows[0].payable_amount))
      pass('Concurrent reopen allows only one winner')
    } finally {
      await db.end()
    }
  })

  console.log('V18 VALIDATION DONE:', passed.length, 'checks on disposable PG17.')
}

main().catch(e => {
  console.error('FAILED', e.code || '', String(e.message).slice(0, 800))
  process.exitCode = 1
})
