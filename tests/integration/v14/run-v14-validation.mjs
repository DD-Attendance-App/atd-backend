/**
 * Local-only: ephemeral PostgreSQL 17 through v11, then v14.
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
import { A, B, e1, w1 } from '../phase2b/lib/cases.mjs'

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
  await db.query(`GRANT SELECT,UPDATE ON public.companies,public.company_members,public.warehouses,
    public.warehouse_members,public.user_profiles,public.employees,public.attendance_settings,
    public.attendance_records,public.attendance_requests,public.monthly_salary TO service_role`)
}

async function verifyConnection(c, cluster, database) {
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
    const dbName = 'v14_' + randomBytes(10).toString('hex')
    async function session(database, asService = false) {
      cluster.checkPid()
      const c = new Client({
        host: '127.0.0.1', port: cluster.port, user: cluster.user,
        password: cluster.password, database, ssl: false,
        connectionTimeoutMillis: 6000, query_timeout: 60000, statement_timeout: 55000,
        application_name: 'attivro-v14-disposable',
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
      await productionBaseline(db, files)
      pass('Production-like baseline')
      await apply(db, 'v7c-payroll-divisor.sql')
      await apply(db, 'v8-payroll-atomic-upsert.sql')
      await apply(db, 'v8b-attendance-record-shape.sql')
      await fixture(db)
      await apply(db, 'v9-phase2b-attendance-payroll-safety.sql')
      await apply(db, 'v10-phase1-attendance-automation.sql')
      await apply(db, 'v11-phase1-scheduler-holidays.sql')
      pass('v7c through v11 applied')
      await apply(db, 'v14-attendance-calendar-reminders.sql')
      pass('v14 applied on v11')

      const version = await db.query(
        `SELECT 1 FROM public.atd_schema_version WHERE version = 'v14-attendance-calendar-reminders'`,
      )
      assert.equal(version.rowCount, 1)

      await db.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON
        public.warehouse_weekly_offs, public.company_holidays, public.app_notifications,
        public.attendance_requests, public.companies, public.warehouses, public.attendance_settings,
        public.employees TO service_role`)
      await db.query(`GRANT EXECUTE ON FUNCTION public.provision_company_attendance_defaults(uuid,smallint,int,boolean) TO service_role`)
      await db.query(`GRANT EXECUTE ON FUNCTION public.replace_weekly_offs_v1(uuid,uuid,integer[],integer[]) TO service_role`)

      const writer = await session(dbName, true)
      await writer.query(
        `SELECT public.provision_company_attendance_defaults($1::uuid, 0::smallint, 26::int, true)`, [A],
      )
      await writer.query(
        `SELECT public.provision_company_attendance_defaults($1::uuid, 0::smallint, 26::int, false)`, [B],
      )

      const changed = await writer.query(
        `SELECT public.replace_weekly_offs_v1($1::uuid, NULL, ARRAY[1,3], ARRAY[0]) AS r`, [A],
      )
      assert.equal(changed.rows[0].r.changed, true)
      const stored = await writer.query(
        `SELECT weekday FROM warehouse_weekly_offs WHERE company_id=$1 AND warehouse_id IS NULL AND is_active ORDER BY weekday`,
        [A],
      )
      assert.deepEqual(stored.rows.map(r => r.weekday), [1, 3])
      pass('Weekly offs replace Sunday with Monday and Wednesday')

      const stale = await writer.query(
        `SELECT public.replace_weekly_offs_v1($1::uuid, NULL, ARRAY[2], ARRAY[0]) AS r`, [A],
      )
      assert.equal(stale.rows[0].r.conflict, true)
      const unchanged = await writer.query(
        `SELECT weekday FROM warehouse_weekly_offs WHERE company_id=$1 AND warehouse_id IS NULL AND is_active ORDER BY weekday`,
        [A],
      )
      assert.deepEqual(unchanged.rows.map(r => r.weekday), [1, 3])
      pass('Stale expected weekdays conflict and leave the calendar unchanged')

      const cleared = await writer.query(
        `SELECT public.replace_weekly_offs_v1($1::uuid, NULL, ARRAY[]::integer[], ARRAY[1,3]) AS r`, [A],
      )
      assert.equal(cleared.rows[0].r.changed, true)
      const empty = await writer.query(
        `SELECT weekday, is_active FROM warehouse_weekly_offs WHERE company_id=$1 AND warehouse_id IS NULL ORDER BY weekday`,
        [A],
      )
      assert.ok(empty.rows.some(r => r.is_active === false))
      assert.equal(empty.rows.filter(r => r.is_active).length, 0)
      pass('Explicit empty weekly schedule is stored')

      await assert.rejects(
        writer.query(`SELECT public.replace_weekly_offs_v1($1::uuid, $2::uuid, ARRAY[0], ARRAY[0])`, [B, w1]),
        /Unknown site/,
      )
      pass('Foreign site weekly-off write is rejected')

      await writer.query(
        `INSERT INTO app_notifications(company_id, audience, employee_id, type, title, body, reminder_key)
         VALUES ($1, 'employee', $2, 'missing_attendance_today', 't', 'b', $3)`,
        [A, e1, A + ':employee:x:missing:2026-12-29'],
      )
      await assert.rejects(
        writer.query(
          `INSERT INTO app_notifications(company_id, audience, employee_id, type, title, body, reminder_key)
           VALUES ($1, 'employee', $2, 'missing_attendance_today', 't', 'b', $3)`,
          [A, e1, A + ':employee:x:missing:2026-12-29'],
        ),
        /uq_d3a2_reminder_key|duplicate key/,
      )
      pass('Reminder keys are unique')
    } finally {
      const results = await Promise.allSettled([...clients].map(c => c.end()))
      if (results.some(r => r.status === 'rejected')) throw new Error('Connection close failed')
    }
  })

  console.log('V14 VALIDATION DONE:', passed.length, 'checks on disposable PG17.')
}

main().catch(e => {
  console.error('FAILED', e.code || '', String(e.message).slice(0, 800))
  if (e.where) console.error(String(e.where).slice(0, 300))
  process.exitCode = 1
})
