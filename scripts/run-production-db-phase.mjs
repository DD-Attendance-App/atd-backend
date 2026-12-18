/**
 * Production DB: backup verify + apply SQL files via psql.
 * Requires in atd-backend/.env (never commit):
 *   SUPABASE_DB_PASSWORD=...  OR  DATABASE_URL=postgres://postgres:...@db.<ref>.supabase.co:5432/postgres
 * Optional: PGPASSWORD (ignored if -W used; set for non-interactive pg_dump)
 */
import 'dotenv/config'
import { spawnSync } from 'node:child_process'
import { lookup } from 'node:dns/promises'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const root = path.join(__dirname, '..')
const auditDir = path.join(root, 'docs', 'database-audit')

const ref =
  process.env.SUPABASE_PROJECT_REF?.trim() ||
  (process.env.SUPABASE_URL && new URL(process.env.SUPABASE_URL).hostname.split('.')[0])

async function resolveDbTarget() {
  const direct = process.env.DATABASE_URL?.trim()
  if (direct) {
    const u = new URL(direct)
    return {
      dbUrl: direct,
      host: u.hostname,
      port: u.port || '5432',
      user: u.username || 'postgres',
      database: u.pathname.replace(/^\//, '') || 'postgres',
      password: u.password || process.env.SUPABASE_DB_PASSWORD,
    }
  }
  const pw = process.env.SUPABASE_DB_PASSWORD?.trim()
  if (!pw || !ref) return null
  const pooler = process.env.SUPABASE_POOLER_HOST?.trim() || 'aws-1-ap-south-1.pooler.supabase.com'
  const poolUser = process.env.SUPABASE_DB_USER?.trim() || `postgres.${ref}`
  if (process.env.SUPABASE_USE_POOLER?.trim() !== 'false') {
    const bracketHost = pooler
    const dbUrl = `postgres://${encodeURIComponent(poolUser)}:${encodeURIComponent(pw)}@${bracketHost}:5432/postgres`
    return {
      dbUrl,
      host: pooler,
      port: '5432',
      user: poolUser,
      database: 'postgres',
      password: pw,
      connectHost: pooler,
    }
  }
  const host = process.env.SUPABASE_DB_HOST?.trim() || `db.${ref}.supabase.co`
  let connectHost = host
  if (process.env.SUPABASE_DB_HOSTADDR?.trim()) {
    connectHost = process.env.SUPABASE_DB_HOSTADDR.trim()
  } else if (!host.includes(':')) {
    let resolved = false
    try {
      const rec = await lookup(host, { all: true })
      const v6 = rec.find((r) => r.family === 6)
      const v4 = rec.find((r) => r.family === 4)
      if (v6?.address) {
        connectHost = v6.address
        resolved = true
      } else if (v4?.address) {
        connectHost = v4.address
        resolved = true
      }
    } catch {
      /* Node DNS can fail on IPv6-only Supabase hosts on Windows */
    }
    if (!resolved) {
      const ns = spawnSync('nslookup', [host], { encoding: 'utf8' })
      const lines = (ns.stdout || '').split(/\r?\n/)
      for (const line of lines) {
        const m = line.match(/Address:\s+(\S+)/)
        if (m && m[1] && !m[1].includes(':') === false) {
          if (m[1] !== '127.0.0.1' && !m[1].startsWith('192.168')) {
            connectHost = m[1]
            resolved = true
            break
          }
        }
      }
      if (!resolved) {
        for (const line of lines) {
          const m = line.match(/Address:\s+([0-9a-fA-F:.]+)/)
          if (m?.[1] && m[1].includes(':')) {
            connectHost = m[1]
            break
          }
        }
      }
    }
  }
  const bracketHost = connectHost.includes(':') ? `[${connectHost}]` : connectHost
  const dbUrl = `postgres://postgres:${encodeURIComponent(pw)}@${bracketHost}:5432/postgres`
  return { dbUrl, host, port: '5432', user: 'postgres', database: 'postgres', password: pw, connectHost }
}

function pgBin(name) {
  const candidates = [
    path.join('C:', 'Program Files', 'PostgreSQL', '17', 'bin', `${name}.exe`),
    path.join('C:', 'Program Files', 'PostgreSQL', '16', 'bin', `${name}.exe`),
    name,
  ]
  for (const c of candidates) {
    if (c.includes('Program Files') && fs.existsSync(c)) return c
    const r = spawnSync(c, ['--version'], { encoding: 'utf8' })
    if (r.status === 0) return c
  }
  throw new Error(`PostgreSQL client ${name} not found`)
}

function run(cmd, args, env = {}) {
  const r = spawnSync(cmd, args, {
    encoding: 'utf8',
    env: { ...process.env, ...env },
    stdio: 'inherit',
  })
  if (r.status !== 0) process.exit(r.status ?? 1)
}

const BATCH_DIR = path.join(auditDir, 'sql', 'batches')

const MIGRATE_MULTI_ORDER = [
  ['p0', path.join(auditDir, 'P0_SECURITY_REMEDIATION.sql')],
  ['batch-0', path.join(BATCH_DIR, 'batch-0-v7-catalog-and-control.sql')],
  ['batch-1multi-seed', path.join(BATCH_DIR, 'batch-1multi-seed-companies.sql')],
  ['batch-1a', path.join(BATCH_DIR, 'batch-1a-v7-add-company-id-columns.sql')],
  ['batch-1multi-map', path.join(BATCH_DIR, 'batch-1multi-warehouse-company-map.sql')],
  ['batch-1multi-role-fn', path.join(BATCH_DIR, 'batch-1multi-role-functions.sql')],
  ['batch-1b', path.join(BATCH_DIR, 'batch-1b-owner-warehouse-company-mappings.sql')],
  ['batch-1multi-settings', path.join(BATCH_DIR, 'batch-1multi-global-settings.sql')],
  ['batch-1c', path.join(BATCH_DIR, 'batch-1c-v7-employee-expense-backfill.sql')],
  ['batch-1d', path.join(BATCH_DIR, 'batch-1d-v7-triggers-rls-grants.sql')],
  ['v7b', path.join(root, 'migrations', 'v7b-tenant-hardening.sql')],
  ['v7-storage', path.join(root, 'migrations', 'v7-storage-security.sql')],
]

const phase = process.argv[2] || 'help'

if (phase === 'help') {
  console.log(`Usage: node scripts/run-production-db-phase.mjs <backup|p0|sql|migrate-multi> [file.sql]

Phases:
  backup         — pg_dump + optional local restore verify
  p0             — P0 security remediation
  sql <file>     — run one SQL file
  migrate-multi  — P0 + full multi-tenant batch chain (after backup)

Env: SUPABASE_DB_PASSWORD or DATABASE_URL, SUPABASE_URL (for ref)`)
  process.exit(0)
}

const target = await resolveDbTarget()
if (!target) {
  console.error('Missing DATABASE_URL or SUPABASE_DB_PASSWORD (+ SUPABASE_URL for host).')
  process.exit(1)
}

const { dbUrl, connectHost, password } = target
const pgHost = connectHost || `db.${ref}.supabase.co`
process.env.PGPASSWORD = password || process.env.SUPABASE_DB_PASSWORD

const psql = pgBin('psql')
const pgDump = pgBin('pg_dump')
const pgRestore = pgBin('pg_restore')

if (phase === 'backup') {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 16)
  const outDir = path.join(process.env.USERPROFILE || '', 'Documents', 'attivro-backups', stamp)
  fs.mkdirSync(outDir, { recursive: true })
  const fullDump = path.join(outDir, 'attivro-full.dump')
  const publicDump = path.join(outDir, 'attivro-public.dump')

  const pgUser = target.user || 'postgres'
  run(pgDump, ['-h', pgHost, '-p', '5432', '-U', pgUser, '-d', 'postgres', '-Fc', '-f', fullDump])
  run(pgDump, [
    '-h',
    pgHost,
    '-p',
    '5432',
    '-U',
    pgUser,
    '-d',
    'postgres',
    '--schema=public',
    '-Fc',
    '-f',
    publicDump,
  ])

  const whCount = spawnSync(
    psql,
    [dbUrl, '-tAc', 'select count(*) from public.warehouses'],
    { encoding: 'utf8', env: process.env },
  )
  if (whCount.status !== 0) process.exit(whCount.status ?? 1)
  fs.writeFileSync(path.join(outDir, 'pre-backup-warehouses.txt'), whCount.stdout.trim())

  const localTestDb = `attivro_restore_test_${stamp.replace(/-/g, '')}`
  const createdb = pgBin('createdb')
  const dropdb = pgBin('dropdb')
  const localUrl = process.env.LOCAL_DATABASE_URL || 'postgres://postgres:postgres@127.0.0.1:5432/postgres'

  const cr = spawnSync(createdb, ['-h', '127.0.0.1', '-U', 'postgres', localTestDb], {
    encoding: 'utf8',
    env: process.env,
  })
  if (cr.status === 0) {
    const restore = spawnSync(
      pgRestore,
      ['-h', '127.0.0.1', '-U', 'postgres', '-d', localTestDb, '--no-owner', '--no-acl', fullDump],
      { encoding: 'utf8', env: process.env, stdio: 'inherit' },
    )
    if (restore.status === 0) {
      const check = spawnSync(
        psql,
        [`postgres://postgres@127.0.0.1:5432/${localTestDb}`, '-tAc', 'select count(*) from public.warehouses'],
        { encoding: 'utf8', env: process.env },
      )
      const prod = whCount.stdout.trim()
      const restored = check.stdout?.trim()
      fs.writeFileSync(
        path.join(outDir, 'restore-verify.txt'),
        `prod_warehouses=${prod}\nlocal_warehouses=${restored}\nmatch=${prod === restored}\n`,
      )
      console.log('Restore verify:', prod === restored ? 'PASS' : 'FAIL', { prod, restored })
    } else {
      fs.writeFileSync(path.join(outDir, 'restore-verify.txt'), 'local_pg_restore_skipped_or_failed\n')
      console.warn('Local restore test failed — use Supabase staging project per BACKUP_RESTORE_POWERSHELL.md')
    }
    spawnSync(dropdb, ['-h', '127.0.0.1', '-U', 'postgres', '--if-exists', localTestDb], { env: process.env })
  } else {
    fs.writeFileSync(path.join(outDir, 'restore-verify.txt'), 'local_createdb_unavailable\n')
    console.warn('Local Postgres not available for restore test — confirm via staging project')
  }

  console.log('Backup OK:', outDir)
  process.exit(0)
}

if (phase === 'p0') {
  const sqlFile = path.join(auditDir, 'P0_SECURITY_REMEDIATION.sql')
  run(psql, [dbUrl, '-v', 'ON_ERROR_STOP=1', '-f', sqlFile])
  process.exit(0)
}

if (phase === 'sql') {
  const f = process.argv[3]
  if (!f) {
    console.error('Provide sql path')
    process.exit(1)
  }
  run(psql, [dbUrl, '-v', 'ON_ERROR_STOP=1', '-f', path.resolve(f)])
  process.exit(0)
}

if (phase === 'migrate-multi') {
  for (const [name, file] of MIGRATE_MULTI_ORDER) {
    if (!fs.existsSync(file)) {
      console.error('Missing migration file:', file)
      process.exit(1)
    }
    console.log('\n===', name, '===\n')
    run(psql, [dbUrl, '-v', 'ON_ERROR_STOP=1', '-f', file])
  }
  console.log('\nmigrate-multi complete')
  process.exit(0)
}

console.error('Unknown phase', phase)
process.exit(1)