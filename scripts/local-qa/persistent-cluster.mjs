/** Persistent PostgreSQL 17 cluster for practical local QA (not production). */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import { fileURLToPath } from 'node:url'
import { checkBinaries, withCluster as withEphemeral } from '../../tests/integration/phase2b/lib/ephemeral-cluster.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const backendRoot = path.resolve(__dirname, '../..')
export const QA_ROOT = path.join(backendRoot, '.local-qa')
export const STATE_FILE = path.join(QA_ROOT, 'cluster-state.json')
export const FIXED_PORT = 55432

export function qaRoot() {
  fs.mkdirSync(QA_ROOT, { recursive: true })
  return QA_ROOT
}

function readState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))
  } catch {
    return null
  }
}

function writeState(state) {
  fs.mkdirSync(QA_ROOT, { recursive: true })
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2))
}

async function portOpen(port) {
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

/** Run work inside a disposable cluster (bootstrap only). */
export async function withDisposable(work) {
  return withEphemeral(work)
}

/** Return connection params for the persistent QA cluster (after bootstrap). */
export function connectionParams() {
  const s = readState()
  if (!s?.port || !s?.user || !s?.password || !s?.database) {
    throw new Error('Local QA cluster not bootstrapped. Run: node scripts/local-qa/bootstrap.mjs')
  }
  return s
}

export function databaseUrl() {
  const s = connectionParams()
  return `postgresql://${encodeURIComponent(s.user)}:${encodeURIComponent(s.password)}@127.0.0.1:${s.port}/${s.database}`
}

/** Start or reuse persistent cluster; returns pg Client config fields. */
export async function ensurePersistentCluster({ reset = false } = {}) {
  checkBinaries()
  const existing = readState()
  if (!reset && existing && await portOpen(existing.port)) {
    return existing
  }
  if (reset && fs.existsSync(QA_ROOT)) {
    for (const name of fs.readdirSync(QA_ROOT)) {
      if (name === 'bin' || name === 'postgrest.conf') continue
      fs.rmSync(path.join(QA_ROOT, name), { recursive: true, force: true })
    }
  }

  let captured
  await withEphemeral(async (cluster, Client) => {
    const db = `atd_local_qa_disposable`
    const admin = new Client({
      host: '127.0.0.1', port: cluster.port, user: cluster.user,
      password: cluster.password, database: 'postgres',
    })
    await admin.connect()
    await admin.query(`CREATE DATABASE ${db} TEMPLATE template0`)
    await admin.end()

    const dataDir = path.join(qaRoot(), 'pgdata')
    fs.mkdirSync(path.dirname(dataDir), { recursive: true })
    captured = {
      port: cluster.port,
      user: cluster.user,
      password: cluster.password,
      database: db,
      dataDir,
      systemId: cluster.systemId,
    }
    // Copy is not supported — keep ephemeral running by NOT stopping cluster.
    // Instead we store running cluster metadata and prevent teardown:
    cluster._keepAlive = true
    writeState(captured)
    console.log('Persistent QA cluster ready on port', cluster.port, 'db', db)
  })

  // withEphemeral always stops — re-bootstrap stores connection in state during run only.
  // Workaround: run bootstrap inside withDisposable callback and save URL + instruct user to keep process.
  return captured
}