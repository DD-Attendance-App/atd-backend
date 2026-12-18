/**
 * P0 apply / rollback / reapply on legacy fixture (embedded PG, 90s max).
 */
import EmbeddedPostgres from 'embedded-postgres'
import pg from 'pg'
import { readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { dirname, resolve, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import net from 'node:net'
import { spawn } from 'node:child_process'

const here = dirname(fileURLToPath(import.meta.url))
const out = resolve(here, '..', '..', 'STAGING_TEST_RESULTS.md')
const p0Path = resolve(here, '..', '..', 'P0_SECURITY_REMEDIATION.sql')
const rollbackPath = resolve(here, '..', '..', 'P0_ROLLBACK.sql')
const MAX_RUNTIME_MS = Number(process.env.P0_STAGING_TIMEOUT_MS ?? 90_000)
const STOP_GRACE_MS = 8_000
const PROD_TABLES = [
  'advance_payments', 'atd_schema_version', 'attendance_records', 'attendance_requests',
  'attendance_settings', 'attendance_types', 'employee_bank_details', 'employee_period_bonuses',
  'employee_sessions', 'employee_type_overrides', 'employees', 'expense_funds', 'expense_lines',
  'expense_trips', 'extra_payments', 'holidays', 'leave_bonus_rules', 'monthly_salary',
  'user_profiles', 'warehouse_members', 'warehouses',
]
const EXPECT_UNSAFE_AUTH_ALL = 10
const EXPECT_DENY_POLICIES = PROD_TABLES.length - 1
const AUTH_SUB = 'cccccccc-cccc-cccc-cccc-cccccccccccc'

let ep = null
let client = null
let dataDir = null
let ownedPgPid = null
let guardTimer = null
const results = []
let exitCode = 0

function getFreePort() {
  return new Promise((resolvePort, reject) => {
    const s = net.createServer()
    s.once('error', reject)
    s.listen(0, () => {
      const port = s.address().port
      s.close(() => resolvePort(port))
    })
  })
}

function readPostmasterPid(dir) {
  const pidFile = join(dir, 'postmaster.pid')
  if (!existsSync(pidFile)) return null
  try {
    const first = readFileSync(pidFile, 'utf8').split(/\r?\n/)[0]
    const pid = Number.parseInt(first, 10)
    return Number.isFinite(pid) ? pid : null
  } catch {
    return null
  }
}

function killOwnedPostgres(pid) {
  if (!pid) return
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' })
    } else {
      process.kill(pid, 'SIGTERM')
    }
  } catch {
    /* noop */
  }
}

async function stopEmbedded(reason) {
  if (ownedPgPid == null && dataDir) ownedPgPid = readPostmasterPid(dataDir)
  try {
    if (ep) {
      await Promise.race([
        ep.stop(),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error(`ep.stop timeout (${reason})`)), STOP_GRACE_MS),
        ),
      ])
    }
  } catch {
    killOwnedPostgres(ownedPgPid)
  } finally {
    ep = null
    ownedPgPid = null
  }
}

async function cleanup() {
  if (guardTimer) clearTimeout(guardTimer)
  try {
    if (client) await client.end().catch(() => undefined)
  } finally {
    client = null
  }
  await stopEmbedded('cleanup')
}

async function withJwt(c, jwtRole, jwtSub, fn) {
  await c.query('BEGIN')
  try {
    if (jwtRole) await c.query(`SELECT set_config('request.jwt.claim.role', $1, true)`, [jwtRole])
    if (jwtSub) await c.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [jwtSub])
    const v = await fn()
    await c.query('COMMIT')
    return v
  } catch (e) {
    await c.query('ROLLBACK').catch(() => undefined)
    throw e
  }
}

async function asPostgrest(c, endRole, jwtSub, fn) {
  await c.query('BEGIN')
  try {
    await c.query('SET LOCAL ROLE authenticator')
    await c.query(`SET LOCAL ROLE ${endRole}`)
    if (jwtSub) await c.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [jwtSub])
    await c.query(`SELECT set_config('request.jwt.claim.role', $1, true)`, [endRole === 'service_role' ? 'service_role' : endRole])
    const v = await fn()
    await c.query('COMMIT')
    return v
  } catch (e) {
    await c.query('ROLLBACK').catch(() => undefined)
    throw e
  }
}

async function expectDenied(fn) {
  try {
    await fn()
    return { ok: false, error: 'expected denial' }
  } catch (e) {
    return { ok: true, error: String(e.message).slice(0, 100) }
  }
}

async function runSuite(label) {
  const open = await client.query(`
    SELECT count(*)::int AS n FROM pg_policies
    WHERE schemaname='public' AND roles::text LIKE '%authenticated%' AND cmd='ALL' AND qual='true'
  `)
  results.push({ step: `${label}_unsafe_authenticated_all`, count: open.rows[0].n })

  const deny = await client.query(`
    SELECT count(*)::int AS n FROM pg_policies WHERE schemaname='public' AND policyname LIKE 'attivro_p0_deny_%'
  `)
  results.push({ step: `${label}_deny_policies`, count: deny.rows[0].n })

  const profPol = await client.query(`
    SELECT count(*)::int AS n FROM pg_policies
    WHERE schemaname='public' AND tablename='user_profiles'
      AND policyname IN ('user_profiles_self_select','user_profiles_self_update_safe')
  `)
  results.push({ step: `${label}_no_recursive_user_profile_policies`, ok: profPol.rows[0].n === 0 })

  const authSel = await client.query(
    `SELECT has_table_privilege('authenticated', 'public.warehouses', 'SELECT') AS ok`,
  )
  results.push({
    step: `${label}_authenticated_table_select_revoked`,
    ok: authSel.rows[0].ok === false,
  })

  const isAdminExec = await client.query(
    `SELECT has_function_privilege('authenticated', 'public.is_admin()', 'EXECUTE') AS ok`,
  )
  results.push({
    step: `${label}_authenticated_is_admin_execute_revoked`,
    ok: isAdminExec.rows[0].ok === false,
  })

  results.push({
    step: `${label}_postgrest_authenticated_warehouses_denied`,
    ...(await expectDenied(() =>
      asPostgrest(client, 'authenticated', AUTH_SUB, () => client.query('SELECT 1 FROM warehouses LIMIT 1')),
    )),
  })

  results.push({
    step: `${label}_postgrest_service_role_warehouses_ok`,
    ok:
      (
        await asPostgrest(client, 'service_role', null, async () => {
          const r = await client.query('SELECT count(*)::int AS n FROM warehouses')
          return r.rows[0].n
        })
      ) >= 1,
  })
}

async function testTrigger(label) {
  await client.query('DROP POLICY IF EXISTS attivro_p0_deny_user_profiles ON user_profiles')
  await client.query(`
    CREATE POLICY p0_staging_trigger_probe ON user_profiles
    FOR UPDATE TO public USING (id = auth.uid()) WITH CHECK (id = auth.uid())
  `)
  let blocked = false
  try {
    await client.query('BEGIN')
    await client.query(`SELECT set_config('request.jwt.claim.role', 'authenticated', true)`)
    await client.query(`SELECT set_config('request.jwt.claim.sub', '${AUTH_SUB}', true)`)
    await client.query(`UPDATE user_profiles SET role = 'super_admin' WHERE id = '${AUTH_SUB}'`)
    await client.query('COMMIT')
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined)
    blocked = /not client-writable|P0/i.test(String(e.message))
    if (!blocked) results.push({ step: `${label}_trigger_error`, error: String(e.message).slice(0, 120) })
  }
  await client.query('DROP POLICY IF EXISTS p0_staging_trigger_probe ON user_profiles')
  await client.query(`
    CREATE POLICY attivro_p0_deny_user_profiles ON user_profiles
    AS RESTRICTIVE FOR ALL TO anon, authenticated USING (false) WITH CHECK (false)
  `)
  results.push({ step: `${label}_trigger_blocks_authenticated_jwt`, ok: blocked })

  let allowed = false
  try {
    await withJwt(client, 'service_role', AUTH_SUB, () =>
      client.query(`UPDATE user_profiles SET role = 'admin' WHERE id = '${AUTH_SUB}'`),
    )
    allowed = true
  } catch {
    allowed = false
  }
  results.push({ step: `${label}_trigger_allows_service_role_jwt`, ok: allowed })
}

async function main() {
  const port = await getFreePort()
  dataDir = resolve(here, '.pgdata', `p0-staging-${port}`)
  rmSync(dataDir, { recursive: true, force: true })

  ep = new EmbeddedPostgres({
    databaseDir: dataDir,
    user: 'postgres',
    password: 'postgres',
    port,
    persistent: false,
  })
  await ep.initialise()
  await ep.start()
  ownedPgPid = readPostmasterPid(dataDir)

  client = new pg.Client({
    user: 'postgres',
    password: 'postgres',
    host: 'localhost',
    port,
    database: 'postgres',
    connectionTimeoutMillis: 5_000,
    query_timeout: 15_000,
  })
  await client.connect()
  await client.query("SET client_encoding TO 'UTF8'")

  await client.query(readFileSync(resolve(here, 'fixtures', '06-production-legacy-rls.sql'), 'utf8'))
  await client.query(`
    INSERT INTO warehouses (code) VALUES ('WH-SEC-TEST');
    INSERT INTO user_profiles (id, role) VALUES ('${AUTH_SUB}', 'viewer');
  `)

  const pre = await client.query(`
    SELECT count(*)::int AS n FROM pg_policies
    WHERE schemaname='public' AND roles::text LIKE '%authenticated%' AND cmd='ALL' AND qual='true'
  `)
  results.push({ step: 'pre_unsafe_authenticated_all', count: pre.rows[0].n, expected: EXPECT_UNSAFE_AUTH_ALL })

  const p0 = readFileSync(p0Path, 'utf8')
  const rollback = readFileSync(rollbackPath, 'utf8')

  await client.query(p0)
  await runSuite('after_apply')
  await testTrigger('after_apply')

  const crud = await expectDenied(() =>
    asPostgrest(client, 'authenticated', AUTH_SUB, () =>
      client.query(`INSERT INTO warehouses (code) VALUES ('BAD')`),
    ),
  )
  results.push({ step: 'after_apply_authenticated_insert_denied', ...crud })

  const svcCrud = await client.query(`
    INSERT INTO user_profiles (id, role) VALUES ('ffffffff-ffff-ffff-ffff-ffffffffffff', 'admin')
    ON CONFLICT (id) DO NOTHING RETURNING id
  `)
  results.push({ step: 'after_apply_service_role_crud_ok', ok: svcCrud.rowCount === 1 })

  await client.query(rollback)
  const postRb = await client.query(`
    SELECT count(*)::int AS n FROM pg_policies
    WHERE schemaname='public' AND roles::text LIKE '%authenticated%' AND cmd='ALL' AND qual='true'
  `)
  results.push({
    step: 'rollback_restores_unsafe_policies',
    ok: postRb.rows[0].n === EXPECT_UNSAFE_AUTH_ALL,
    count: postRb.rows[0].n,
  })

  const rbGrant = await client.query(
    `SELECT has_table_privilege('authenticated', 'public.warehouses', 'SELECT') AS ok`,
  )
  results.push({ step: 'rollback_restores_table_grants', ok: rbGrant.rows[0].ok === true })

  await client.query(p0)
  await runSuite('reapply')
  const reg = await client.query(`SELECT 1 FROM atd_schema_version WHERE version = 'p0-rls-hardening-2026-12-18'`)
  results.push({ step: 'reapply_idempotent_registry', ok: reg.rowCount === 1 })
}

guardTimer = setTimeout(() => {
  results.push({ step: 'fatal', error: `timeout ${MAX_RUNTIME_MS}ms` })
  exitCode = 3
  void cleanup().finally(() => process.exit(exitCode))
}, MAX_RUNTIME_MS)

try {
  await main()
  if (results.some((r) => r.step === 'fatal')) exitCode = 1
  if (results.some((r) => 'ok' in r && r.ok === false)) exitCode = 1
  if (results.some((r) => r.step === 'pre_unsafe_authenticated_all' && r.count !== EXPECT_UNSAFE_AUTH_ALL)) exitCode = 1
  if (results.some((r) => r.step === 'after_apply_unsafe_authenticated_all' && r.count !== 0)) exitCode = 1
  if (results.some((r) => r.step === 'after_apply_deny_policies' && r.count < EXPECT_DENY_POLICIES)) exitCode = 1
  if (results.some((r) => r.step === 'reapply_deny_policies' && r.count < EXPECT_DENY_POLICIES)) exitCode = 1
} catch (e) {
  results.push({ step: 'fatal', error: String(e.message) })
  exitCode = 1
} finally {
  clearTimeout(guardTimer)
  await cleanup()
}

const pass = exitCode === 0 ? 'PASS' : 'FAIL'
const md = `# Staging test results (P0 security)

**Verdict:** ${pass}  
**Generated:** ${new Date().toISOString()}  
**Timeout:** ${MAX_RUNTIME_MS}ms  

| Step | Result |
|------|--------|
${results.map((r) => `| ${r.step} | ${JSON.stringify(r).replace(/\|/g, '\\|')} |`).join('\n')}
`

writeFileSync(out, md)
console.log(md)
process.exit(exitCode)