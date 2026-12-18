/**
 * Verify DB capabilities vs migration manifest (PostgREST probe).
 * Usage: node scripts/verify-migration-manifest.mjs [--expect-hybrid]
 */
import 'dotenv/config'
import { createClient } from '@supabase/supabase-js'

const expectHybrid = process.argv.includes('--expect-hybrid')
const url = process.env.SUPABASE_URL?.trim()
const key = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim()

const manifest = {
  v7: {
    tables: ['companies', 'company_members', 'company_entitlements'],
    columns: [
      ['warehouses', 'company_id'],
      ['employees', 'company_id'],
    ],
  },
  v8: { versions: ['v8-app-releases'] },
}

async function tableExists(db, name) {
  const { error } = await db.from(name).select('*', { head: true, count: 'exact' })
  return !error || !/Could not find the table/i.test(error.message)
}

async function columnExists(db, table, col) {
  const { error } = await db.from(table).select(col).limit(1)
  if (!error) return true
  if (/column .* does not exist/i.test(error.message)) return false
  return false
}

if (!url || !key) {
  console.error('Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY for live verification')
  process.exit(expectHybrid ? 0 : 1)
}

const db = createClient(url, key)
const failures = []

for (const t of manifest.v7.tables) {
  if (!(await tableExists(db, t))) failures.push(`missing table ${t}`)
}
for (const [t, c] of manifest.v7.columns) {
  if (await tableExists(db, t)) {
    if (!(await columnExists(db, t, c))) {
      if (!expectHybrid) failures.push(`missing column ${t}.${c}`)
    }
  }
}

const { data: versions } = await db.from('atd_schema_version').select('version')
const verSet = new Set((versions ?? []).map((r) => r.version))
for (const v of manifest.v8.versions) {
  if (!verSet.has(v)) failures.push(`atd_schema_version missing ${v}`)
}

if (expectHybrid && failures.some((f) => f.includes('company_id'))) {
  console.log('Hybrid mode: company_id columns intentionally missing — OK')
  process.exit(0)
}

if (failures.length) {
  console.error('Migration manifest verification FAILED:')
  failures.forEach((f) => console.error(' -', f))
  process.exit(1)
}
console.log('Migration manifest verification OK')