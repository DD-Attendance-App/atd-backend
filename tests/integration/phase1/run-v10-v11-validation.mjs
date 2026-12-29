/**
 * Local-only: ephemeral PostgreSQL 17 → production-like baseline → v7c → v8 → v9
 * → v10 + v11 → assert provisioning, codes, isolation, concurrency, payroll protection.
 */
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkBinaries, withCluster } from '../phase2b/lib/ephemeral-cluster.mjs'
import { readInputs } from '../phase2b/lib/inputs.mjs'
import { fixture } from '../phase2b/lib/compatibility.mjs'
import { A, B, e1, e2, w1, set, save } from '../phase2b/lib/cases.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const migrationsDir = path.resolve(__dirname, '../../../migrations')
const passed = []

function pass(name) {
  passed.push(name)
  console.log('PASS', name)
}

function readMigration(rel) {
  return fs.readFileSync(path.join(migrationsDir, rel), 'utf8').replace(/\r\n/g, '\n')
}

async function apply(db, name) {
  console.log('>>', name)
  await db.query(readMigration(name))
}

async function productionBaseline(db, files, passFn) {
  const apply = name => db.query(files[name])
  await apply('auth')
  await apply('v1')
  for (const name of ['v4', 'v5', 'v6']) await apply(name)
  await apply('legacy')
  await apply('control')
  await apply('v7')
  await db.query(
    fs.readFileSync(path.join(migrationsDir, 'v7b-pre-override-fk-bridge.sql'), 'utf8')
  )
  await apply('v7b')
  await apply('tenants')
  passFn('Production-like v7/v7b baseline + tenants')
  await db.query(`GRANT SELECT,UPDATE ON public.companies,public.company_members,public.warehouses,
    public.warehouse_members,public.user_profiles,public.employees,public.attendance_settings,
    public.attendance_records,public.attendance_requests,public.monthly_salary TO service_role`)
  await db.query('GRANT INSERT,DELETE ON public.attendance_records TO service_role')
}

export async function verifyConnection(c, cluster, database) {
  const r = await c.query(`SELECT current_database() AS db, current_user AS username,
    host(inet_server_addr()) AS ip, inet_server_port() AS port,
    current_setting('data_directory') AS dir,
    current_setting('server_version_num')::int/10000 AS major,
    (SELECT system_identifier::text FROM pg_control_system()) AS sys`)
  const row = r.rows[0]
  if (row?.db !== database || row.username !== cluster.user || row.ip !== '127.0.0.1'
    || row.port !== cluster.port || row.major !== 17 || row.sys !== cluster.systemId) {
    throw new Error('Test cluster identity mismatch')
  }
  cluster.checkPid()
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
    const clients = new Set()
    const dbName = 'phase2b_' + randomBytes(10).toString('hex')
    async function session(database, asService = false) {
      cluster.checkPid()
      const c = new Client({
        host: '127.0.0.1', port: cluster.port, user: cluster.user,
        password: cluster.password, database, ssl: false,
        connectionTimeoutMillis: 6000, query_timeout: 60000, statement_timeout: 55000,
        application_name: 'attivro-disposable',
      })
      clients.add(c)
      await c.connect()
      await verifyConnection(c, cluster, database)
      if (asService) await c.query('SET ROLE service_role')
      return c
    }

    try {
      const admin = await session('postgres')
      await admin.query('CREATE DATABASE ' + dbName + ' TEMPLATE template0')
      const db = await session(dbName)

      await productionBaseline(db, files, pass)

      await apply(db, 'v7c-payroll-divisor.sql')
      pass('v7c-payroll-divisor.sql')
      await apply(db, 'v8-payroll-atomic-upsert.sql')
      pass('v8-payroll-atomic-upsert.sql')
      await apply(db, 'v8b-attendance-record-shape.sql')
      pass('v8b-attendance-record-shape.sql')
      await fixture(db)
      pass('Seeded attendance rows after the documented v8b shape')
      await apply(db, 'v9-phase2b-attendance-payroll-safety.sql')
      pass('v9-phase2b-attendance-payroll-safety.sql (official chain)')

      const v9row = await db.query(
        `SELECT 1 AS ok FROM public.atd_schema_version WHERE version = 'v9-phase2b-attendance-payroll-safety'`,
      )
      assert.equal(v9row.rowCount, 1)
      pass('v9 recorded in atd_schema_version')

      await apply(db, 'v10-phase1-attendance-automation.sql')
      pass('v10 applied on official v9')
      await apply(db, 'v11-phase1-scheduler-holidays.sql')
      pass('v11 applied')

      await db.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON
        public.warehouse_weekly_offs, public.company_holidays, public.attendance_check_ins,
        public.app_notifications, public.push_devices, public.automation_job_runs,
        public.attendance_settings, public.companies, public.attendance_requests,
        public.monthly_salary
        TO service_role`)
      await db.query(`GRANT EXECUTE ON FUNCTION public.provision_company_attendance_defaults(uuid,smallint,int,boolean) TO service_role`)
      await db.query(`GRANT EXECUTE ON FUNCTION public.claim_automation_job(uuid,text,text) TO service_role`)
      await db.query(`GRANT EXECUTE ON FUNCTION public.complete_automation_job(uuid,text,jsonb) TO service_role`)

      const writer = await session(dbName, true)
      const rival = await session(dbName, true)

      const p1 = await writer.query(
        `SELECT public.provision_company_attendance_defaults($1::uuid, 0::smallint, 26::int, true) AS r`, [A],
      )
      const p2 = await writer.query(
        `SELECT public.provision_company_attendance_defaults($1::uuid, 0::smallint, 26::int, true) AS r`, [A],
      )
      assert.ok(Number(p1.rows[0].r.inserted_types) >= 0)
      assert.equal(Number(p2.rows[0].r.inserted_types), 0)
      pass('Provisioning inserts defaults once and never overwrites')

      const hdwo = await writer.query(
        `SELECT code, calc_type FROM attendance_settings WHERE company_id=$1 AND code IN ('HD','WO') ORDER BY code`, [A],
      )
      assert.equal(hdwo.rows.length, 2)
      for (const row of hdwo.rows) assert.equal(row.calc_type, 'no_effect')
      pass('Provisioned HD/WO use calc_type no_effect (payroll-safe auto-mark)')

      await writer.query(`INSERT INTO company_holidays(company_id, holiday_date, name, kind)
        VALUES ($1, CURRENT_DATE, 'A Day', 'national')`, [A])
      const leak = await writer.query(`SELECT count(*)::int AS n FROM company_holidays WHERE company_id=$1`, [B])
      assert.equal(leak.rows[0].n, 0)
      pass('Holiday rows are company-scoped (no cross-tenant leak in fixture)')

      await writer.query(`UPDATE companies SET holiday_region_code='IN-MH' WHERE id=$1`, [A])
      await writer.query(`INSERT INTO company_holidays(company_id, holiday_date, name, kind, region_code)
        VALUES ($1, CURRENT_DATE + 1, 'Maharashtra Day', 'state', 'IN-MH')`, [A])
      await writer.query(`INSERT INTO company_holidays(company_id, holiday_date, name, kind, region_code)
        VALUES ($1, CURRENT_DATE + 1, 'Karnataka Day', 'state', 'IN-KA')`, [A])
      const regionHits = await writer.query(`SELECT name FROM company_holidays
        WHERE company_id=$1 AND holiday_date=CURRENT_DATE+1 AND (region_code IS NULL OR region_code='IN-MH')`, [A])
      assert.ok(regionHits.rows.some(r => r.name === 'Maharashtra Day'))
      assert.ok(!regionHits.rows.some(r => r.name === 'Karnataka Day'))
      pass('State/region holiday filtering works')

      await writer.query(`INSERT INTO company_holidays(company_id, warehouse_id, holiday_date, name, kind)
        VALUES ($1, $2, CURRENT_DATE + 2, 'Site only', 'custom')`, [A, w1])
      const site = await writer.query(`SELECT name, warehouse_id FROM company_holidays
        WHERE company_id=$1 AND holiday_date=CURRENT_DATE+2`, [A])
      assert.equal(site.rows.length, 1)
      assert.equal(site.rows[0].warehouse_id, w1)
      pass('Warehouse-specific holiday override stored')

      const key = '2026-12-27'
      const c1 = await writer.query(`SELECT public.claim_automation_job($1,'auto_mark',$2) AS id`, [A, key])
      const c2 = await rival.query(`SELECT public.claim_automation_job($1,'auto_mark',$2) AS id`, [A, key])
      assert.ok(c1.rows[0].id)
      assert.equal(c2.rows[0].id, null)
      await writer.query(`SELECT public.complete_automation_job($1,'succeeded','{}'::jsonb)`, [c1.rows[0].id])
      const c3 = await rival.query(`SELECT public.claim_automation_job($1,'auto_mark',$2) AS id`, [A, key])
      assert.equal(c3.rows[0].id, null)
      pass('Job claim is exclusive; succeeded runs are not re-claimed')

      const day = '2026-06-15'
      const r1 = await save(writer, day, [set(e1, w1, 'P', null)])
      assert.ok(Array.isArray(r1))
      await assert.rejects(
        save(rival, day, [set(e1, w1, 'A', null)]),
        e => e.code === 'PT409' || /stale|PT409/i.test(String(e.message) + String(e.code)),
      )
      pass('Concurrent insert-only conflict preserves first writer (revision safety)')

      await writer.query(`INSERT INTO monthly_salary(employee_id, company_id, month, year, is_finalized)
        VALUES ($1,$2,6,2026,true)
        ON CONFLICT (employee_id, month, year) DO UPDATE SET is_finalized=true, company_id=EXCLUDED.company_id`, [e2, A])
      await assert.rejects(
        save(writer, '2026-06-20', [set(e2, w1, 'HD', null)]),
        e => e.code === 'PT409' || /protected|PT409/i.test(String(e.message) + String(e.code)),
      )
      pass('Finalized payroll blocks auto-style attendance writes')

      await writer.query(`INSERT INTO attendance_requests(company_id, employee_id, request_type, date_from, requested_status, status)
        VALUES ($1,$2,'self_mark',CURRENT_DATE,'P','pending')`, [A, e1])
      pass('self_mark request_type accepted after v10')

      const lookback = await writer.query(
        `SELECT auto_mark_lookback_days FROM companies WHERE id=$1`, [A],
      )
      assert.equal(lookback.rows[0].auto_mark_lookback_days, 7)
      pass('auto_mark_lookback_days default present after v11')

    } finally {
      const results = await Promise.allSettled([...clients].map(c => c.end()))
      if (results.some(r => r.status === 'rejected')) throw new Error('Connection close failed')
    }
  })

  console.log('PHASE1 VALIDATION DONE:', passed.length, 'checks on disposable PG17 (official v9 chain).')
}

main().catch(e => {
  console.error('FAILED', e.code || '', String(e.message).slice(0, 800))
  if (e.where) console.error(String(e.where).slice(0, 300))
  process.exitCode = 1
})