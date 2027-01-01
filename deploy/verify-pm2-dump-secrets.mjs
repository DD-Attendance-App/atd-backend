#!/usr/bin/env node
/**
 * Ensures PM2 dump.pm2 does not persist production secrets (only non-secret env from ecosystem).
 * Usage: PM2_DUMP=/path/to/dump.pm2 node deploy/verify-pm2-dump-secrets.mjs
 */
import { readFileSync, existsSync } from 'node:fs'

const dumpPath = process.env.PM2_DUMP || `${process.env.HOME || ''}/.pm2/dump.pm2`
if (!existsSync(dumpPath)) {
  console.log('SKIP pm2 dump check (no file)')
  process.exit(0)
}

const FORBIDDEN = [
  'SUPABASE_SERVICE_ROLE_KEY',
  'SUPABASE_JWT_SECRET',
  'EMP_JWT_SECRET',
  'FIREBASE_SERVICE_ACCOUNT_JSON',
  'SCHEDULER_CRON_SECRET',
  'DATABASE_URL',
  'SUPABASE_DB_PASSWORD',
]

const raw = readFileSync(dumpPath, 'utf8')
let apps
try {
  apps = JSON.parse(raw)
} catch {
  console.error('FAIL pm2 dump is not valid JSON')
  process.exit(1)
}

const leaks = []
for (const app of apps) {
  const blocks = [
    app?.pm2_env?.env,
    app?.pm2_env?.env_production,
    app?.env,
  ].filter(Boolean)
  for (const env of blocks) {
    for (const key of FORBIDDEN) {
      const val = env[key]
      if (typeof val === 'string' && val.trim().length > 0) {
        leaks.push(`${app.name || '?'}:${key}`)
      }
    }
  }
}

if (leaks.length) {
  console.error(`FAIL pm2 dump contains secret env keys: ${leaks.join(', ')}`)
  process.exit(1)
}

console.log('PASS pm2 dump has no forbidden secret env keys')