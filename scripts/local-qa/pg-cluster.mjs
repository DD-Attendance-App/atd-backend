import fs from 'node:fs'
import path from 'node:path'
import net from 'node:net'
import { fileURLToPath } from 'node:url'
import { randomBytes } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { checkBinaries } from '../../tests/integration/phase2b/lib/ephemeral-cluster.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
export const QA_DIR = path.resolve(__dirname, '../../.local-qa')
export const STATE_PATH = path.join(QA_DIR, 'cluster-state.json')
export const PORT = 55432
const bin = 'C:/Program Files/PostgreSQL/17/bin'

function exec(tool, args, opts = {}) {
  const allowStopped = opts.allowStopped === true
  const timeoutMs = opts.timeoutMs ?? 180000
  const env = { LC_ALL: 'C', LANG: 'C', TZ: 'UTC' }
  for (const k of ['SystemRoot', 'WINDIR', 'SystemDrive', 'ComSpec', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'USERNAME']) {
    if (process.env[k]) env[k] = process.env[k]
  }
  env.PATH = [bin, path.join(env.SystemRoot, 'System32')].join(';')
  const r = spawnSync(path.join(bin, `${tool}.exe`), args, {
    env, cwd: bin, encoding: 'utf8', timeout: timeoutMs, windowsHide: true,
  })
  if (r.error?.code === 'ETIMEDOUT' && opts.ignoreTimeout) return r
  if (r.error || (r.status !== 0 && !(allowStopped && r.status === 3))) {
    throw new Error(`${tool} failed: ${r.error?.message || r.status} ${String(r.stderr || '').slice(-400)}`)
  }
  return r
}

async function waitForPort(port, ms = 120000) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (await portBusy(port)) return true
    await new Promise(r => setTimeout(r, 400))
  }
  return false
}

async function portBusy(port) {
  const s = net.createServer()
  try {
    await new Promise((ok, fail) => {
      s.once('error', fail)
      s.listen(port, '127.0.0.1', ok)
    })
    await new Promise((ok, fail) => s.close(e => (e ? fail(e) : ok())))
    return false
  } catch {
    return true
  }
}

function readState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'))
  } catch {
    return null
  }
}

function writeState(state) {
  fs.mkdirSync(QA_DIR, { recursive: true })
  fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2))
}

export function connectionString() {
  const s = readState()
  if (!s) throw new Error('QA cluster state missing. Run bootstrap.')
  return `postgresql://${encodeURIComponent(s.user)}:${encodeURIComponent(s.password)}@127.0.0.1:${s.port}/${s.database}`
}

export async function ensureCluster({ resetData = false } = {}) {
  checkBinaries()
  fs.mkdirSync(QA_DIR, { recursive: true })
  const data = path.join(QA_DIR, 'pgdata')
  const marker = path.join(QA_DIR, '.cluster-owner')
  let state = readState()

  if (state && await portBusy(state.port || PORT)) {
    if (!resetData) return state
    exec('pg_ctl', ['-D', data, '-m', 'fast', '-w', '-t', '45', 'stop'], { allowStopped: true })
  }

  const user = state?.user || `audit_${randomBytes(6).toString('hex')}`
  const password = state?.password || randomBytes(16).toString('hex')
  const database = state?.database || `phase2b_${randomBytes(10).toString('hex')}`
  const pwfile = path.join(QA_DIR, 'pwfile.tmp')

  if (resetData) {
    if (fs.existsSync(data)) {
      if (await portBusy(state?.port || PORT)) {
        exec('pg_ctl', ['-D', data, '-m', 'fast', '-w', '-t', '45', 'stop'], { allowStopped: true })
      }
      fs.rmSync(data, { recursive: true, force: true })
    }
    if (fs.existsSync(marker)) fs.unlinkSync(marker)
    if (fs.existsSync(STATE_PATH)) fs.unlinkSync(STATE_PATH)
    state = null
  }

  if (!fs.existsSync(data)) {
    fs.mkdirSync(data, { recursive: true })
    if (!fs.existsSync(marker)) fs.writeFileSync(marker, 'local-qa')
    fs.writeFileSync(pwfile, `${password}\n`, { flag: 'wx', mode: 0o600 })
    try {
      exec('initdb', ['-D', data, '-U', user, '--auth=scram-sha-256', '--encoding=UTF8', '--locale=C', '--pwfile=' + pwfile])
    } finally {
      if (fs.existsSync(pwfile)) fs.unlinkSync(pwfile)
    }
    const log = path.join(QA_DIR, 'server.log')
    exec('pg_ctl', ['-D', data, '-l', log, '-o', `-h 127.0.0.1 -p ${PORT} -c max_connections=40 -c timezone=UTC`, 'start'], {
      timeoutMs: 8000, ignoreTimeout: true,
    })
    if (!(await waitForPort(PORT))) {
      throw new Error('Postgres did not accept connections on port ' + PORT)
    }
  } else if (!(await portBusy(PORT))) {
    const log = path.join(QA_DIR, 'server.log')
    exec('pg_ctl', ['-D', data, '-l', log, '-o', `-h 127.0.0.1 -p ${PORT} -c max_connections=40 -c timezone=UTC`, 'start'], {
      timeoutMs: 8000, ignoreTimeout: true,
    })
    if (!(await waitForPort(PORT))) {
      throw new Error('Postgres did not accept connections on port ' + PORT)
    }
  }

  state = { port: PORT, user, password, database, dataDir: data }
  writeState(state)

  const { default: pg } = await import('pg')
  const admin = new pg.Client({
    host: '127.0.0.1', port: PORT, user, password, database: 'postgres',
  })
  await admin.connect()
  const exists = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [state.database])
  if (!exists.rowCount) {
    await admin.query(`CREATE DATABASE ${state.database} TEMPLATE template0`)
  }
  await admin.end()
  return state
}

export async function stopCluster() {
  const data = path.join(QA_DIR, 'pgdata')
  if (!fs.existsSync(data)) return
  exec('pg_ctl', ['-D', data, '-m', 'fast', '-w', '-t', '45', 'stop'], { allowStopped: true })
}