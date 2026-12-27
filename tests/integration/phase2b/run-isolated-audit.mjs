// Local-only Phase 2B diagnostic. This does not apply any changes to an existing DB.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import { checkBinaries, withCluster } from './lib/ephemeral-cluster.mjs'
import { readInputs } from './lib/inputs.mjs'
import { compatibilityInputs, testClears, testSalaryCoordination } from './lib/compatibility.mjs'
import { forwardInputs, testOverrideWriter, testPayrollLock } from './lib/post-v7b.mjs'
import { candidateInputs } from './lib/candidate-inputs.mjs'
import { migrate, probeTrigger } from './lib/verify-migrations.mjs'
import { runSaveAttendanceRegression } from './save-attendance-day-v1.regression.mjs'
import { runReviewScenarios } from './review-attendance-request-v1.scenarios.mjs'
import { testPayrollDivisorFinalization } from './payroll-divisor-finalization.mjs'

const passed = []
let stage = 'local preflight'
let interrupted = false
function stopSoon() {
  interrupted = true
  console.warn('Interrupt received. Finishing the current step, then closing the temporary cluster.')
}
function checkInterrupt() {
  if (interrupted) throw new Error('Stopped by user')
}
function pass(name) {
  checkInterrupt()
  passed.push(name)
  console.log('PASS',name)
}

export async function verifyConnection(c, cluster, database) {
  const r = await c.query(`SELECT current_database() AS db, current_user AS username,
    host(inet_server_addr()) AS ip, inet_server_port() AS port,
    current_setting('data_directory') AS dir,
    current_setting('server_version_num')::int/10000 AS major,
    current_setting('listen_addresses') AS addr,
    (SELECT system_identifier::text FROM pg_control_system()) AS sys`)
  const row = r.rows[0]
  if (row?.db!==database || row.username!==cluster.user || row.ip!=='127.0.0.1' ||
      row.port!==cluster.port || row.major!==17 || row.addr!=='127.0.0.1' || row.sys!==cluster.systemId ||
      fs.realpathSync.native(row.dir).toLowerCase()!==fs.realpathSync.native(cluster.data).toLowerCase()) {
    throw new Error('Test cluster identity mismatch. No SQL setup permitted.')
  }
  cluster.checkPid()
}

async function execute(cluster, Client, files, candidate) {
  checkInterrupt()
  const clients = new Set()
  const db = 'phase2b_'+randomBytes(10).toString('hex')
  async function session(database, asService=false) {
    if (database!==db && database!=='postgres') throw new Error('Unexpected database name')
    cluster.checkPid()
    const c = new Client({ host:'127.0.0.1', port:cluster.port, user:cluster.user,
      password:cluster.password, database, ssl:false, connectionTimeoutMillis:6000,
      query_timeout:35000, statement_timeout:30000, application_name:'attivro-disposable' })
    clients.add(c)
    await c.connect()
    await verifyConnection(c, cluster, database)
    if (asService) {
      await c.query('SET ROLE service_role')
      assert.equal((await c.query('SELECT current_user AS who')).rows[0].who,'service_role')
    }
    return c
  }
  try {
    stage='cluster verification'
    const admin=await session('postgres')
    await admin.query('CREATE DATABASE '+db+' TEMPLATE template0')
    const observer=await session(db)
    pass('New cluster and fresh database verified')
    stage='migration rehearsal'
    await migrate(observer, files, pass, candidate)
    stage='service role and trigger check'
    const writer=await session(db,true)
    const rival=await session(db,true)
    const ctx={writer,rival,observer,pass,candidate}
    await probeTrigger(ctx)
    if (candidate?.forward) await testOverrideWriter(ctx)
    stage='attendance register'
    await runSaveAttendanceRegression(ctx)
    stage='request approval'
    await runReviewScenarios(ctx)
    if (candidate?.compat) {
      stage='zero overtime and metadata'
      await testClears(ctx)
      stage='employee payroll coordination'
      await testSalaryCoordination(ctx)
      stage='payroll divisor and finalization snapshot'
      await testPayrollDivisorFinalization(ctx)
    } else if (candidate?.forward) {
      stage='payroll lock measurement'
      await testPayrollLock(ctx)
    }
    stage='shutdown'
  } finally {
    const results=await Promise.allSettled(Array.from(clients, c=>c.end()))
    if (results.some(r=>r.status==='rejected')) throw new Error('A local test connection did not close cleanly')
  }
}

async function main() {
  const flag=process.argv[2]
  if (process.argv.length!==3 || !['--check','--run','--candidate','--after-v7b','--compat'].includes(flag)) {
    throw new Error('Choose --check, --run, --candidate, --after-v7b or --compat.')
  }
  if (process.env.PHASE2B_DATABASE_URL) throw new Error('Refusing supplied PHASE2B_DATABASE_URL. Use a clean terminal.')
  for (const k of Object.keys(process.env)) {
    if (/^(PG|DATABASE_URL|SUPABASE|POSTGRES)/i.test(k)) delete process.env[k]
  }
  const files=readInputs()
  const candidate=flag==='--compat' ? compatibilityInputs() : flag==='--after-v7b' ? forwardInputs() : flag==='--candidate' ? candidateInputs() : null
  if (candidate?.compat) console.log('COMPAT. Pinned local transaction with default-zero overtime, marked_by and employee-level payroll coordination.')
  else if (candidate?.forward) console.log('AFTER v7b. Verified local inputs. Creating a synthetic baseline without the old code FK.')
  else if (candidate) console.log('LOCAL CANDIDATE. Four SQL hashes verified. No fallback trigger repair.')
  checkBinaries()
  const pg=await import('pg')
  const Client=pg.Client??pg.default?.Client
  if (typeof Client!=='function') throw new Error('The backend pg dependency must already be installed.')
  console.log('PREFLIGHT OK. No database opened yet.')
  if (flag==='--check') return
  stage='temporary cluster startup'
  process.on('SIGINT',stopSoon)
  process.on('SIGTERM',stopSoon)
  try {
    await withCluster(cluster=>execute(cluster,Client,files,candidate))
  } finally {
    process.off('SIGINT',stopSoon)
    process.off('SIGTERM',stopSoon)
  }
  checkInterrupt()
  if (candidate) {
    stage='local backend role comparison after cleanup'
    const { checkPolicy }=await import('./lib/candidate-policy.mjs')
    await checkPolicy()
    pass('Backend role helper and candidate review matrix agree')
    if (candidate.compat) {
      console.log('COMPAT DONE:',passed.length,'checks passed on synthetic rows. Temporary cluster removed.')
      console.warn('RELEASE HOLD. Staging, current database drift, salary calculation freshness, API conflict handling, PostgREST and devices require separate checks.')
      return
    }
    console.log(candidate.forward ? 'AFTER v7b DONE:' : 'CANDIDATE DONE:',passed.length,'checks passed using synthetic data. Temporary cluster removed.')
    console.warn('RELEASE HOLD. Confirm the actual schema, payroll lock impact, hosted permissions, PostgREST and client compatibility separately.')
    return
  }
  console.log('DONE:', passed.length, 'checks passed on a temporary cluster using synthetic data and test-only candidates.')
  console.warn('RELEASE HOLD: this is not the unchanged production rollout. Review FK changes, role alignment, lock waits, hosted grants and PostgREST separately.')
}

if (process.argv[1] && fs.realpathSync.native(process.argv[1])===fs.realpathSync.native(new URL(import.meta.url))) {
  main().catch(e=>{
    console.error('FAILED during',stage,'after',passed.length,'checks.', e.code||'', String(e.message).slice(0,600))
    if (e.where) console.error(String(e.where).slice(0,300))
    process.exitCode=1
  })
}
