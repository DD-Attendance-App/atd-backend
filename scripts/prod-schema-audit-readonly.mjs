/**
 * Read-only production schema / partial-onboarding audit (service role).
 * Usage: node scripts/prod-schema-audit-readonly.mjs
 */
import 'dotenv/config'
import { createClient } from '@supabase/supabase-js'

const url = process.env.SUPABASE_URL?.trim()
const key = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim()
if (!url || !key) {
  console.error('Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY')
  process.exit(1)
}

const db = createClient(url, key)

async function probeTable(name) {
  const { error } = await db.from(name).select('*').limit(1)
  if (!error) return { exists: true, error: null }
  if (/Could not find the table|relation .* does not exist/i.test(error.message)) {
    return { exists: false, error: error.message }
  }
  return { exists: true, error: error.message }
}

async function probeWarehousesCompanyId() {
  const { error } = await db.from('warehouses').select('company_id').limit(1)
  if (!error) return 'present'
  if (/column warehouses\.company_id|column .*company_id does not exist/i.test(error.message)) return 'missing'
  return `probe_error:${error.message}`
}

const tables = ['warehouses', 'warehouse_members', 'companies', 'company_members', 'atd_schema_version', 'user_profiles']
console.log('SUPABASE_URL host:', new URL(url).hostname)
console.log('--- table probes ---')
for (const t of tables) {
  const r = await probeTable(t)
  console.log(`${t}:`, r.exists ? 'exists' : 'missing', r.error ? `(${r.error.slice(0, 80)})` : '')
}
console.log('warehouses.company_id:', await probeWarehousesCompanyId())

console.log('--- partial onboarding (counts only) ---')
const { count: partialCo, error: e1 } = await db
  .from('companies')
  .select('id', { count: 'exact', head: true })
  .neq('onboarding_step', 'done')
if (e1) console.log('companies partial count:', e1.message)
else console.log('companies with onboarding_step != done:', partialCo ?? 0)

const { data: cmRows, error: e2 } = await db.from('company_members').select('user_id, company_id').limit(5000)
if (e2) {
  console.log('company_members audit:', e2.message)
} else {
  const { data: wmRows, error: e3 } = await db.from('warehouse_members').select('user_id').limit(10000)
  if (e3) console.log('warehouse_members audit:', e3.message)
  else {
    const wmUsers = new Set((wmRows ?? []).map((r) => r.user_id))
    const noWh = (cmRows ?? []).filter((r) => !wmUsers.has(r.user_id)).length
    console.log('company_members without any warehouse_member (sample cap):', noWh)
  }
}

console.log('warehouses count:', await db.from('warehouses').select('id', { count: 'exact', head: true }).then((r) => r.count ?? r.error?.message))