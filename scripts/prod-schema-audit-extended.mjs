/**
 * Extended read-only PostgREST probes (not a substitute for SQL Editor audit).
 */
import 'dotenv/config'
import { createClient } from '@supabase/supabase-js'

const url = process.env.SUPABASE_URL?.trim()
const key = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim()
if (!url || !key) process.exit(0)

const ref = new URL(url).hostname.split('.')[0]
const db = createClient(url, key)

const tables = [
  'user_profiles', 'user_preferences', 'warehouses', 'warehouse_members',
  'employees', 'attendance_settings', 'attendance_records', 'attendance_requests',
  'advance_payments', 'monthly_salary', 'employee_type_overrides',
  'leave_bonus_rules', 'employee_period_bonuses', 'employee_bank_details',
  'expense_trips', 'expense_funds', 'expense_lines',
  'companies', 'company_members', 'company_invites', 'company_entitlements',
  'audit_logs', 'plans', 'atd_schema_version', 'atd_migration_control',
]

const columnProbes = [
  ['employees', 'company_id'],
  ['employees', 'warehouse_id'],
  ['employees', 'archive_reason'],
  ['expense_funds', 'payment_method'],
  ['warehouses', 'company_id'],
]

console.log('project_ref', ref)
console.log('--- atd_schema_version ---')
const ver = await db.from('atd_schema_version').select('version, applied_at, notes')
console.log(ver.error ? ver.error.message : ver.data)

console.log('--- tables ---')
for (const t of tables) {
  const { error } = await db.from(t).select('*').limit(1)
  let status = 'ok'
  if (error) {
    status = error.code === 'PGRST205' || error.message.includes('Could not find') ? 'MISSING' : `err:${error.message.slice(0, 60)}`
  }
  console.log(t, status)
}

console.log('--- column probes ---')
for (const [t, c] of columnProbes) {
  const { error } = await db.from(t).select(c).limit(1)
  console.log(`${t}.${c}`, error ? error.message.slice(0, 80) : 'present')
}

const buckets = ['app-releases', 'expense-proofs']
for (const b of buckets) {
  const { data, error } = await db.storage.from(b).list('', { limit: 1 })
  console.log(`storage:${b}`, error ? error.message.slice(0, 60) : `ok files:${data?.length ?? 0}`)
}