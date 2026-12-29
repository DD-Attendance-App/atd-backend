/**
 * Disposable PG17: full chain through v12 + v12b workforce hardening smoke checks.
 */
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkBinaries, withCluster } from '../phase2b/lib/ephemeral-cluster.mjs'
import { readInputs } from '../phase2b/lib/inputs.mjs'
import { fixture } from '../phase2b/lib/compatibility.mjs'
import { A, e1, w1, set, save } from '../phase2b/lib/cases.mjs'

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
  for (const k of Object.keys(process.env)) {
    if (/^(PG|DATABASE_URL|SUPABASE|POSTGRES|PHASE2B)/i.test(k)) delete process.env[k]
  }
  checkBinaries()
  const files = readInputs()
  const pg = await import('pg')
  const Client = pg.Client ?? pg.default?.Client

  await withCluster(async (cluster) => {
    const dbName = 'phase2b_' + randomBytes(10).toString('hex')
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
      application_name: 'attivro-disposable',
    })
    await db.connect()
    await productionBaseline(db, files)
    await db.query(readMigration('v7c-payroll-divisor.sql'))
    await db.query(readMigration('v8-payroll-atomic-upsert.sql'))
    await db.query(readMigration('v8b-attendance-record-shape.sql'))
    await fixture(db)
    pass('Fixture + v7c/v8/v8b')
    for (const m of [
      'v9-phase2b-attendance-payroll-safety.sql',
      'v10-phase1-attendance-automation.sql', 'v11-phase1-scheduler-holidays.sql',
      'v12-phase2-workforce-management.sql', 'v12b-phase2-workforce-hardening.sql',
    ]) {
      await db.query(readMigration(m))
      pass('Applied ' + m)
    }

    await db.query(`GRANT EXECUTE ON FUNCTION public.post_leave_ledger_v1(uuid,uuid,uuid,date,numeric,text,uuid,text,uuid,text) TO service_role`)
    await db.query(`GRANT EXECUTE ON FUNCTION public.claim_automation_job(uuid,text,text) TO service_role`)
    await db.query(`GRANT SELECT,UPDATE ON public.companies, public.leave_types, public.leave_balances,
      public.workforce_policy_versions TO service_role`)

    const reviewer = 'f1111111-1111-4111-8111-111111111111'
    await db.query(`INSERT INTO auth.users (id, email) VALUES ($1,'rev@invalid') ON CONFLICT DO NOTHING`, [reviewer])
    await db.query(`INSERT INTO user_profiles (id, role, is_active, is_super_admin)
      VALUES ($1,'admin',true,false) ON CONFLICT (id) DO NOTHING`, [reviewer])
    await db.query(`INSERT INTO company_members (company_id, user_id, role, is_active)
      VALUES ($1,$2,'admin',true) ON CONFLICT DO NOTHING`, [A, reviewer])
    await db.query(`INSERT INTO warehouse_members (warehouse_id, user_id, role)
      VALUES ($1,$2,'admin') ON CONFLICT DO NOTHING`, [w1, reviewer])

    await db.query('SET ROLE service_role')

    await db.query(`UPDATE companies SET workforce_management_enabled = true WHERE id = $1`, [A])
    await db.query(`INSERT INTO workforce_policy_versions(company_id, effective_from, leave_balance_enabled)
      VALUES ($1, '2020-01-01', true)`, [A])
    const lt = await db.query(`INSERT INTO leave_types(company_id, code, label, counts_against_balance)
      VALUES ($1,'CL','Casual',true) RETURNING id`, [A])
    const ltId = lt.rows[0].id
    await db.query(`SELECT post_leave_ledger_v1($1,$2,$3,CURRENT_DATE,5,'opening',NULL,'open',NULL,'open:1')`,
      [A, e1, ltId])
    const idem = await db.query(`SELECT post_leave_ledger_v1($1,$2,$3,CURRENT_DATE,1,'accrual',NULL,'a',NULL,'idem:1')`,
      [A, e1, ltId])
    const idem2 = await db.query(`SELECT post_leave_ledger_v1($1,$2,$3,CURRENT_DATE,1,'accrual',NULL,'a',NULL,'idem:1')`,
      [A, e1, ltId])
    assert.equal(idem.rows[0].post_leave_ledger_v1, idem2.rows[0].post_leave_ledger_v1)
    pass('Leave ledger idempotency key dedupes')

    const bal = await db.query(`SELECT balance_days FROM leave_balances WHERE employee_id=$1 AND leave_type_id=$2`, [e1, ltId])
    assert.ok(Number(bal.rows[0].balance_days) >= 6)
    pass('Leave balance updated with locking path')

    const c1 = await db.query(`SELECT claim_automation_job($1,'leave_accrual',$2) AS id`, [A, '2026-01'])
    const c2 = await db.query(`SELECT claim_automation_job($1,'leave_accrual',$2) AS id`, [A, '2026-01'])
    assert.ok(c1.rows[0].id)
    assert.equal(c2.rows[0].id, null)
    pass('Leave accrual job claim is exclusive')

    await db.query('RESET ROLE')

    await db.query(`UPDATE workforce_policy_versions SET auto_deduct_leave_on_approval = true
      WHERE company_id = $1`, [A])
    await db.query(`UPDATE leave_balances SET balance_days = 1 WHERE employee_id = $1 AND leave_type_id = $2`, [e1, ltId])

    async function leavePreview(requestId) {
      const { rows } = await db.query(`
        SELECT jsonb_build_object(
          'id', q.id, 'employee_id', q.employee_id, 'warehouse_id', e.warehouse_id,
          'request_type', q.request_type, 'date_from', q.date_from, 'date_to', q.date_to,
          'requested_status', q.requested_status, 'ot_hours', q.ot_hours, 'reason', q.reason,
          'leave_type_id', q.leave_type_id, 'leave_days', q.leave_days,
          'cancels_request_id', q.cancels_request_id,
          'marks', coalesce((SELECT jsonb_object_agg(to_char(m.date,'YYYY-MM-DD'),
            jsonb_build_object('revision', m.revision, 'ot_hours', m.ot_hours, 'status', m.status))
            FROM attendance_records m WHERE m.employee_id = q.employee_id AND m.company_id = q.company_id
            AND m.date BETWEEN q.date_from AND coalesce(q.date_to, q.date_from)), '{}'::jsonb)
        ) AS p FROM attendance_requests q JOIN employees e ON e.id = q.employee_id WHERE q.id = $1`, [requestId])
      return rows[0].p
    }
    async function approveLeave(requestId) {
      const p = await leavePreview(requestId)
      await db.query(`SELECT public.review_attendance_request_v1($1,$2,$3::uuid[],$4,'approved',NULL,$5::jsonb)`,
        [requestId, A, [w1], reviewer, JSON.stringify(p)])
    }

    const r1 = await db.query(`INSERT INTO attendance_requests
      (company_id, employee_id, request_type, date_from, date_to, requested_status, leave_type_id, leave_days)
      VALUES ($1,$2,'leave','2026-08-01','2026-08-01','L',$3,1) RETURNING id`, [A, e1, ltId])
    const r2 = await db.query(`INSERT INTO attendance_requests
      (company_id, employee_id, request_type, date_from, date_to, requested_status, leave_type_id, leave_days)
      VALUES ($1,$2,'leave','2026-08-02','2026-08-02','L',$3,1) RETURNING id`, [A, e1, ltId])
    await approveLeave(r1.rows[0].id)
    await assert.rejects(
      () => approveLeave(r2.rows[0].id),
      e => /Insufficient leave balance/i.test(String(e.message)),
    )
    pass('Sequential leave approvals cannot overdraw balance')

    await db.query(`UPDATE leave_balances SET balance_days = 1 WHERE employee_id = $1 AND leave_type_id = $2`, [e1, ltId])
    const rp1 = await db.query(`INSERT INTO attendance_requests
      (company_id, employee_id, request_type, date_from, date_to, requested_status, leave_type_id, leave_days)
      VALUES ($1,$2,'leave','2026-09-01','2026-09-01','L',$3,1) RETURNING id`, [A, e1, ltId])
    const rp2 = await db.query(`INSERT INTO attendance_requests
      (company_id, employee_id, request_type, date_from, date_to, requested_status, leave_type_id, leave_days)
      VALUES ($1,$2,'leave','2026-09-02','2026-09-02','L',$3,1) RETURNING id`, [A, e1, ltId])
    const mkClient = () => new Client({
      host: '127.0.0.1', port: cluster.port, user: cluster.user,
      password: cluster.password, database: dbName, ssl: false,
    })
    const parallelApprove = async (client, requestId) => {
      const p = (await client.query(`
        SELECT jsonb_build_object(
          'id', q.id, 'employee_id', q.employee_id, 'warehouse_id', e.warehouse_id,
          'request_type', q.request_type, 'date_from', q.date_from, 'date_to', q.date_to,
          'requested_status', q.requested_status, 'ot_hours', q.ot_hours, 'reason', q.reason,
          'leave_type_id', q.leave_type_id, 'leave_days', q.leave_days,
          'cancels_request_id', q.cancels_request_id,
          'marks', coalesce((SELECT jsonb_object_agg(to_char(m.date,'YYYY-MM-DD'),
            jsonb_build_object('revision', m.revision, 'ot_hours', m.ot_hours, 'status', m.status))
            FROM attendance_records m WHERE m.employee_id = q.employee_id AND m.company_id = q.company_id
            AND m.date BETWEEN q.date_from AND coalesce(q.date_to, q.date_from)), '{}'::jsonb)
        ) AS p FROM attendance_requests q JOIN employees e ON e.id = q.employee_id WHERE q.id = $1`, [requestId])).rows[0].p
      await client.query(`SELECT public.review_attendance_request_v1($1,$2,$3::uuid[],$4,'approved',NULL,$5::jsonb)`,
        [requestId, A, [w1], reviewer, JSON.stringify(p)])
    }
    const cx1 = mkClient()
    const cx2 = mkClient()
    await cx1.connect()
    await cx2.connect()
    const parallel = await Promise.allSettled([
      parallelApprove(cx1, rp1.rows[0].id),
      parallelApprove(cx2, rp2.rows[0].id),
    ])
    await cx1.end()
    await cx2.end()
    const parallelOk = parallel.filter(r => r.status === 'fulfilled').length
    assert.equal(parallelOk, 1, `expected one approval, got outcomes: ${parallel.map(r => r.status).join(',')}`)
    const balAfterParallel = await db.query(`SELECT balance_days FROM leave_balances WHERE employee_id=$1 AND leave_type_id=$2`, [e1, ltId])
    assert.ok(Number(balAfterParallel.rows[0].balance_days) < 0.5)
    pass('Parallel leave approvals cannot both debit one balance unit')

    const leak = await db.query(`SELECT count(*)::int AS n FROM leave_types WHERE company_id <> $1`, [A])
    assert.equal(leak.rows[0].n, 0)
    pass('Leave types tenant-scoped (smoke)')

    await db.query(`INSERT INTO monthly_salary(employee_id, company_id, month, year, is_finalized)
      VALUES ($1,$2,6,2026,true) ON CONFLICT (employee_id, month, year) DO UPDATE SET is_finalized=true`, [e1, A])
    await assert.rejects(
      save(db, '2026-06-20', [set(e1, w1, 'HD', null)], A),
      e => /PT409|protected/i.test(String(e.message) + String(e.code)),
    )
    pass('Finalized payroll still blocks writes after v12b')

    await db.end()
  })

  console.log('V12 VALIDATION DONE:', passed.length)
}

main().catch(e => {
  console.error('FAILED', e.message)
  process.exitCode = 1
})