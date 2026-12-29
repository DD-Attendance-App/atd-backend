#!/usr/bin/env node
/** Apply prerequisites + exact migrations/v9-phase2b-attendance-payroll-safety.sql on disposable PG 17. */
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import { join } from 'node:path'
import { checkBinaries, withCluster } from '../tests/integration/phase2b/lib/ephemeral-cluster.mjs'
import { readInputs } from '../tests/integration/phase2b/lib/inputs.mjs'
import { fixture } from '../tests/integration/phase2b/lib/compatibility.mjs'
import { verifyConnection } from '../tests/integration/phase2b/run-isolated-audit.mjs'
import { backendRoot } from '../tests/integration/phase2b/lib/paths.mjs'

/** Hosted path: v7 + v7b without override company_id or Phase 2B replay. */
async function productionBaseline(db, files, pass) {
  const apply = name => db.query(files[name])
  await apply('auth')
  await apply('v1')
  for (const name of ['v4', 'v5', 'v6']) await apply(name)
  await apply('legacy')
  await apply('control')
  await apply('v7')
  await db.query(
    fs.readFileSync(join(backendRoot, 'migrations/v7b-pre-override-fk-bridge.sql'), 'utf8'),
  )
  await apply('v7b')
  await apply('tenants')
  pass('v7/v7b baseline without employee_type_overrides.company_id (production-like)')
  await db.query(`GRANT SELECT,UPDATE ON public.companies,public.company_members,public.warehouses,
    public.warehouse_members,public.user_profiles,public.employees,public.attendance_settings,
    public.attendance_records,public.attendance_requests,public.monthly_salary TO service_role`)
  await db.query('GRANT INSERT,DELETE ON public.attendance_records TO service_role')
}

if (process.env.PHASE2B_DATABASE_URL) throw new Error('Refusing PHASE2B_DATABASE_URL')
for (const k of Object.keys(process.env)) {
  if (/^(PG|DATABASE_URL|SUPABASE|POSTGRES)/i.test(k)) delete process.env[k]
}

async function main() {
  checkBinaries()
  const pg = await import('pg')
  const Client = pg.Client ?? pg.default?.Client
  const files = readInputs()
  const read = name => fs.readFileSync(join(backendRoot, name), 'utf8').replace(/\r\n/g, '\n')

  await withCluster(async cluster => {
    const db = `phase2b_${randomBytes(10).toString('hex')}`
    const base = {
      host: '127.0.0.1',
      port: cluster.port,
      user: cluster.user,
      password: cluster.password,
      ssl: false,
      application_name: 'attivro-disposable',
      connectionTimeoutMillis: 6000,
      query_timeout: 120000,
      statement_timeout: 90000,
    }
    const admin = new Client({ ...base, database: 'postgres' })
    await admin.connect()
    await admin.query(`CREATE DATABASE ${db} TEMPLATE template0`)
    await admin.end()

    const c = new Client({ ...base, database: db })
    await c.connect()
    await verifyConnection(c, cluster, db)
    const pass = name => console.log('PASS', name)
    await productionBaseline(c, files, pass)
    await c.query(read('migrations/v7c-payroll-divisor.sql'))
    pass('v7c-payroll-divisor.sql')
    await c.query(read('migrations/v8-payroll-atomic-upsert.sql'))
    pass('v8-payroll-atomic-upsert.sql')
    await c.query(read('migrations/v8b-attendance-record-shape.sql'))
    pass('v8b-attendance-record-shape.sql')
    await fixture(c)
    pass('seeded attendance rows after the documented v8b shape')
    await c.query(read('migrations/v9-phase2b-attendance-payroll-safety.sql'))
    pass('v9-phase2b-attendance-payroll-safety.sql')
    const row = await c.query(
      `SELECT 1 AS ok FROM public.atd_schema_version WHERE version = 'v9-phase2b-attendance-payroll-safety'`,
    )
    if (row.rowCount !== 1) throw new Error('v9 version row missing after migration')
    pass('v9 recorded in atd_schema_version')
    await c.end()
  })
  console.log('OK: v9 production migration on isolated PostgreSQL 17')
}

main().catch(err => {
  console.error(err)
  process.exit(1)
})