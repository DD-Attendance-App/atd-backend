/**
 * Read-only PostgREST snapshot for multi-tenant warehouse → company planning.
 * Does not write secrets.
 */
import 'dotenv/config'
import { createClient } from '@supabase/supabase-js'

const url = process.env.SUPABASE_URL?.trim()
const key = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim()
if (!url || !key) {
  console.error('Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY')
  process.exit(1)
}

const sb = createClient(url, key, { auth: { persistSession: false } })

const { data: wh, error: e1 } = await sb
  .from('warehouses')
  .select('id,name,code,address,is_active,created_at')
  .order('code')
if (e1) {
  console.error(e1)
  process.exit(1)
}

const { data: wm } = await sb.from('warehouse_members').select('warehouse_id,user_id,role')
const { data: up } = await sb.from('user_profiles').select('id,role,is_super_admin,display_name')

const { data: emps } = await sb.from('employees').select('id,warehouse_id,user_id,archived_at')

const prof = new Map((up ?? []).map((p) => [p.id, p]))
const membersByWh = new Map()
for (const m of wm ?? []) {
  if (!membersByWh.has(m.warehouse_id)) membersByWh.set(m.warehouse_id, [])
  membersByWh.get(m.warehouse_id).push(m)
}

const empByWh = new Map()
for (const e of emps ?? []) {
  if (!empByWh.has(e.warehouse_id)) empByWh.set(e.warehouse_id, { total: 0, active: 0 })
  const b = empByWh.get(e.warehouse_id)
  b.total += 1
  if (!e.archived_at) b.active += 1
}

const rows = []
for (const w of wh ?? []) {
  const mems = membersByWh.get(w.id) ?? []
  const emp = empByWh.get(w.id) ?? { total: 0, active: 0 }
  const owners = mems.filter((m) => m.role === 'owner' || m.role === 'admin')
  rows.push({
    warehouse_id: w.id,
    site_code: w.code,
    name: w.name,
    members: mems.map((m) => ({
      user_id: m.user_id,
      wm_role: m.role,
      profile_role: prof.get(m.user_id)?.role,
      is_super_admin: prof.get(m.user_id)?.is_super_admin ?? false,
      display_name: prof.get(m.user_id)?.display_name ?? null,
    })),
    member_count: mems.length,
    owner_user_ids: owners.map((o) => o.user_id),
    employees_total: emp.total,
    employees_active: emp.active,
  })
}

console.log(
  JSON.stringify(
    {
      warehouse_count: rows.length,
      employee_rows: emps?.length ?? 0,
      profile_count: up?.length ?? 0,
      rows,
    },
    null,
    2,
  ),
)