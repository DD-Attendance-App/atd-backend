#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { connectionString, QA_DIR } from './pg-cluster.mjs'
import { ensurePostgrest } from './fetch-postgrest.mjs'

const backendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const envPath = path.join(backendRoot, '.env.qa.local')
if (!fs.existsSync(envPath)) {
  console.error('Missing .env.qa.local — run: node scripts/local-qa/bootstrap.mjs')
  process.exit(1)
}

const jwtSecret = 'local-qa-jwt-secret-at-least-32-chars'
const conf = `db-uri = "${connectionString()}"
db-schemas = "public"
db-anon-role = "anon"
server-port = 3000
jwt-secret = "${jwtSecret}"
`
const confPath = path.join(QA_DIR, 'postgrest.conf')
fs.mkdirSync(QA_DIR, { recursive: true })
fs.writeFileSync(confPath, conf)

const postgrest = ensurePostgrest()
const pgBin = process.env.PG_BIN || 'C:/Program Files/PostgreSQL/17/bin'
const prEnv = { ...process.env, PATH: `${pgBin};${process.env.PATH || ''}` }
console.log('Starting PostgREST on http://127.0.0.1:3000 …')
const pr = spawn(postgrest, [confPath], { stdio: 'inherit', cwd: QA_DIR, env: prEnv })

async function waitForPostgrest() {
  const serviceKey = process.env.QA_SERVICE_ROLE_KEY
    || 'eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIiwiaWF0IjoxNzk4MzQwMjgyLCJleHAiOjIxMTM5MTYyODJ9.s-DWvOmpD87B7HBPxQobsMMhJXLb01BKgkN65ENvITw'
  for (let i = 0; i < 40; i++) {
    try {
      const res = await fetch('http://127.0.0.1:3000/atd_schema_version?select=version&limit=1', {
        headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` },
      })
      if (res.ok) return
    } catch { /* retry */ }
    await new Promise(r => setTimeout(r, 500))
  }
  throw new Error('PostgREST did not become ready on port 3000')
}
await waitForPostgrest()

const backendEnv = { ...process.env }
for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
  const m = /^([^#=]+)=(.*)$/.exec(line.trim())
  if (m) backendEnv[m[1].trim()] = m[2].trim()
}

console.log('Starting backend on http://127.0.0.1:4000 (LOCAL_QA) …')
const be = spawn('npm', ['run', 'dev'], {
  cwd: backendRoot,
  env: backendEnv,
  shell: true,
  stdio: 'inherit',
})

const feRoot = path.resolve(backendRoot, '../atd-frontend')
const feEnv = { ...process.env, VITE_LOCAL_QA: '1' }
const feQaEnv = path.join(feRoot, '.env.qa.local')
if (fs.existsSync(feQaEnv)) {
  for (const line of fs.readFileSync(feQaEnv, 'utf8').split(/\r?\n/)) {
    const m = /^([^#=]+)=(.*)$/.exec(line.trim())
    if (m) feEnv[m[1].trim()] = m[2].trim()
  }
}

console.log('Starting frontend on http://localhost:5173 (VITE_LOCAL_QA) …')
const fe = spawn('npm', ['run', 'dev'], {
  cwd: feRoot,
  env: feEnv,
  shell: true,
  stdio: 'inherit',
})

function shutdown() {
  pr.kill()
  be.kill()
  fe.kill()
  process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)

pr.on('exit', code => {
  if (code && code !== 0) console.error('PostgREST exited', code)
})