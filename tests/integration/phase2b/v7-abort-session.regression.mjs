/**
 * P1-C17 aborted-session guard — separate from positive 2B bootstrap.
 * NOT RUN in preparation phase.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { connectPg } from './lib/pg-guard.mjs'
import { dropPublic } from './lib/bootstrap-positive.mjs'
import { readSql, authStub, canonicalMigrationsDir } from './lib/paths.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const leanBaseline = path.join(__dirname, '../sql/01-legacy-baseline.sql')
const seedLegacy = path.join(__dirname, '../sql/02-seed-legacy.sql')

async function leanReset(client) {
  await dropPublic(client)
  await client.query(readSql(authStub))
  await client.query(readSql(leanBaseline))
  await client.query(readSql(seedLegacy))
}

export async function runV7AbortSessionRegression(client) {
  await leanReset(client)
  let aborted = false
  try {
    await client.query(readSql(path.join(canonicalMigrationsDir, 'v7-companies-tenant-foundation.sql')))
  } catch (e) {
    aborted = /P1-C02|atd_migration_control/i.test(String(e.message))
    if (!aborted) throw e
  }
  if (!aborted) throw new Error('expected v7 abort without control table')

  await client.query('ROLLBACK').catch(() => {})

  const probe = await client.query('SELECT 1 AS ok')
  if (probe.rows[0]?.ok !== 1) throw new Error('session not clean after ROLLBACK')

  await leanReset(client)
  return { aborted: true, cleanAfterRollback: true }
}

async function main() {
  const client = await connectPg()
  try {
    const r = await runV7AbortSessionRegression(client)
    console.log('OK v7-abort-session', r)
  } finally {
    await client.end()
  }
}

if (process.argv[1]?.includes('v7-abort-session.regression')) {
  main().catch((e) => {
    console.error('FAIL', e.message)
    process.exit(1)
  })
}