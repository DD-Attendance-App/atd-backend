import Fastify from 'fastify'
import { afterAll, beforeEach, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { getDb } from '../db/supabase.js'
import { can } from '../lib/permissions.js'
import { attendanceRoutes } from './attendance.js'

vi.mock('../db/supabase.js', () => ({ getDb: vi.fn() }))
vi.mock('../config.js', () => ({ env: { TENANT_MODE: true } }))

const date = '2026-04-12'
const uuid = (n: number) => '10000000-0000-4000-8000-' + String(n).padStart(12, '0')
const [company, site, other, one, two, foreign, inactive, moved, newHire] = [1, 2, 3, 4, 5, 6, 7, 8, 9].map(uuid)
const staff = [one, two, foreign, inactive, moved, newHire].map(id => ({
  id, company_id: id === foreign ? other : company, warehouse_id: id === moved ? other : site,
  name: 'Fixture', emp_code: id.slice(-2), is_active: id !== inactive,
  joining_date: id === newHire ? '2026-05-01' : '2025-01-01',
}))
type Mark = { status: string; revision: string; notes?: string; ot_hours?: number }
type Change = { employee_id: string; warehouse_id: string; op: string; expected: string | null; status?: string }
let records: Map<string, Mark>
let sequence: number
let approved: Set<string>
let finalized: Set<string>
let beforeCommit: () => void
let mode: 'normal' | 'missing' | 'partial' | 'lookup' | 'truncated' | 'network'
const set = (id: string, status: string, expected: string | null): Change =>
  ({ employee_id: id, warehouse_id: site, op: 'set', status, expected })
const clear = (id: string, expected: string): Change =>
  ({ employee_id: id, warehouse_id: site, op: 'clear', expected })

// Model the persistence boundary separately from the HTTP route. Inject races
// after validation, then publish the new map only if the entire batch succeeds.
const rpc = vi.fn(async (name: string, args: {
  p_company: string; p_warehouses: string[]; p_date: string; p_changes: Change[]
}) => {
  if (name !== 'save_attendance_day_v1' || args.p_company !== company || args.p_date !== date
    || args.p_warehouses[0] !== site) throw new Error('wrong scope')
  if (mode === 'missing') return { error: { code: 'PGRST202', message: 'private detail' } }
  beforeCommit()
  const next = new Map(records)
  const data = []
  for (const c of args.p_changes) {
    const key = c.employee_id
    const old = next.get(key)
    const conflict = (message: string) => ({ error: { code: 'PT409', details: key, message } })
    if ((old?.revision ?? null) !== c.expected) return conflict('stale')
    if (approved.has(key) || finalized.has(key)) return conflict('protected')
    if (c.op === 'clear') {
      if (old?.notes != null || old?.ot_hours != null) return conflict('metadata')
      next.delete(key)
    } else {
      next.set(key, { ...old, status: c.status!, revision: uuid(++sequence) })
    }
    data.push({ employee_id: key, revision: next.get(key)?.revision ?? null, status: c.status ?? null })
  }
  records = next
  if (mode === 'network') throw new Error('private detail')
  return { data: mode === 'partial' ? data.slice(1) : data, error: null }
})

function from(table: string) {
  const filters: ((row: Record<string, unknown>) => boolean)[] = []
  let single = false
  let offset = 0
  const query = {
    select: () => query, order: () => query, or: () => query,
    eq(key: string, value: unknown) {
      if (!key.includes('.')) filters.push(row => row[key] === value)
      return query
    },
    in(key: string, ids: string[]) { filters.push(row => ids.includes(String(row[key]))); return query },
    lte(key: string, value: string) {
      if (key === 'joining_date') filters.push(row => String(row[key]) <= value)
      return query
    },
    range(from: number) { offset = from; return query },
    maybeSingle() { single = true; return query },
    then(resolve: (v: unknown) => void) {
      if (table === 'employees' && mode === 'lookup') return resolve({ error: { message: 'private detail' } })
      const lists: Record<string, Record<string, unknown>[]> = {
        companies: [{ id: company, status: 'active' }],
        company_members: [{ user_id: 'admin', company_id: company, is_active: true, role: 'admin' }],
        company_holidays: [],
        warehouse_weekly_offs: [],
        attendance_settings: ['P', 'A', 'HD', 'L'].map(code => ({ code, is_active: true, company_id: company })),
        employees: staff.map(e => ({
          ...e,
          attendance_records: records.has(e.id) ? [{ ...records.get(e.id), company_id: company }] : [],
          attendance_requests: approved.has(e.id) ? [{ id: 'approved' }] : [],
          monthly_salary: finalized.has(e.id) ? [{ is_finalized: true }] : [],
        })),
      }
      const matches = (lists[table] ?? []).filter(row => filters.every(fn => fn(row)))
      const page = table === 'employees' ? matches.slice(offset, offset + 1) : matches
      resolve({ data: single ? matches[0] : mode === 'truncated' && offset ? [] : page, count: matches.length, error: null })
    },
  }
  return query
}

const app = Fastify()
app.decorate('authenticateAdmin', async req => {
  req.admin = {
    id: 'admin', role: req.headers.viewer ? 'viewer' : 'admin', is_super_admin: false,
    permissions: ['attendance:view', 'attendance:edit'], warehouse_ids: [site],
    company_id: company, company_ids: [company], company_role: 'admin',
  }
})
app.decorate('requirePermission', permission => async (req, reply) => {
  if (!can(req.admin!.role, permission)) reply.code(403).send({ error: 'Forbidden' })
})
app.register(attendanceRoutes)
afterAll(() => app.close())
beforeEach(() => {
  sequence = 100
  records = new Map([[one, { status: 'P', revision: uuid(10) }], [two, { status: 'A', revision: uuid(11) }]])
  beforeCommit = () => {}
  mode = 'normal'
  approved = new Set()
  finalized = new Set()
  rpc.mockClear()
  vi.mocked(getDb).mockReturnValue({ from, rpc } as unknown as ReturnType<typeof getDb>)
})
const url = '/api/admin/attendance/bulk'
const post = (payload: object, headers = {}) => app.inject({ method: 'POST', url, payload, headers })
const save = (...changes: Change[]) => post({ date, warehouse_id: site, changes })
const day = () => app.inject('/api/admin/attendance/day?date=' + date + '&warehouse_id=' + site)
async function reload() {
  const res = await day()
  expect(res.statusCode).toBe(200)
  expect(res.json()).toMatchObject({ count: 2, complete: true, date })
  return res.json().employees as { id: string; revision: string; status: string | null; day_kind?: string }[]
}

it('labels unmarked Sunday rows as weekly off without writing a mark', async () => {
  records.delete(one)
  const rows = await reload()
  expect(rows.find(row => row.id === one)).toMatchObject({ status: null, day_kind: 'weekly_off' })
  expect(rows.find(row => row.id === two)).toMatchObject({ status: 'A', day_kind: 'weekly_off' })
})

it('preserves two admins independent changes across a capped read and reload', async () => {
  const a = await reload()
  const b = await reload()
  expect(a.map(e => e.id)).toEqual([one, two])
  expect((await save(set(one, 'A', a[0].revision))).statusCode).toBe(200)
  expect((await save(set(two, 'P', b[1].revision))).statusCode).toBe(200)
  expect((await reload()).map(e => e.status)).toEqual(['A', 'P'])
  expect(rpc.mock.calls.map(([, args]) => args.p_changes.length)).toEqual([1, 1])
})

it('rejects stale edits and clears, even when a mark returned to its old value', async () => {
  const [old] = await reload()
  await save(set(one, 'A', old.revision))
  const [changed] = await reload()
  expect(changed.revision).not.toBe(old.revision)
  await save(set(one, 'P', changed.revision))
  expect((await save(set(one, 'L', old.revision))).statusCode).toBe(409)
  expect((await save(clear(one, old.revision))).statusCode).toBe(409)
  expect((await reload())[0].status).toBe('P')
})

it('inserts then clears a mark, preserving blank through reload and rejecting an old update', async () => {
  records.delete(one)
  expect((await save(set(one, 'A', null))).statusCode).toBe(200)
  const [row] = await reload()
  expect((await save(clear(one, row.revision))).statusCode).toBe(200)
  expect((await reload())[0]).toMatchObject({ status: null, revision: null })
  expect((await save(set(one, 'P', row.revision))).statusCode).toBe(409)
})

it.each(['set', 'clear', 'insert', 'holiday'])('rolls back earlier marks on a late %s race', async op => {
  if (op === 'insert' || op === 'holiday') records.delete(two)
  const [a, b] = await reload()
  beforeCommit = () => { records.set(two, { revision: uuid(77), status: 'L' }) }
  const change = op === 'clear' ? clear(two, b.revision) : set(two, op === 'holiday' ? 'HD' : 'P', b.revision)
  const res = await save(set(one, 'A', a.revision), change)
  expect(res.statusCode).toBe(409)
  expect(res.json()).toMatchObject({ employee_id: two, date, reason: 'stale' })
  expect((await reload()).map(e => e.status)).toEqual(['P', 'L'])
})

it('rejects a metadata-only revision change between validation and commit', async () => {
  beforeCommit = () => { records.set(one, { status: 'P', revision: uuid(55), notes: 'new' }) }
  const response = await save(set(one, 'A', uuid(10)))
  expect(response.statusCode).toBe(409)
  expect(records.get(one)).toMatchObject({ status: 'P', notes: 'new' })
})

it('never interprets an unversioned existing mark as a blank', async () => {
  records.set(one, { status: 'P', revision: '' })
  expect((await day()).statusCode).toBe(503)
  expect((await save(set(one, 'HD', null))).statusCode).toBe(503)
  expect(rpc).not.toHaveBeenCalled()
})

it('changes only status and rejects clearing associated notes or overtime', async () => {
  records.get(one)!.notes = 'fixture'
  records.get(two)!.ot_hours = 2
  expect((await save(set(one, 'L', uuid(10)), set(two, 'P', uuid(11)))).statusCode).toBe(200)
  expect(records.get(one)?.notes).toBe('fixture')
  expect(records.get(two)?.ot_hours).toBe(2)
  for (const row of await reload()) expect((await save(clear(row.id, row.revision))).statusCode).toBe(409)
})

it.each(['leave', 'payroll'])('protects %s before and during commit', async lock => {
  const locks = lock === 'leave' ? approved : finalized
  locks.add(one)
  expect((await save(clear(one, uuid(10)))).statusCode).toBe(409)
  expect(rpc).not.toHaveBeenCalled()
  locks.clear()
  beforeCommit = () => { locks.add(one) }
  expect((await save(set(one, 'HD', uuid(10)))).statusCode).toBe(409)
  expect(records.get(one)?.status).toBe('P')
})

it.each([foreign, inactive, moved, newHire, uuid(555)])('rejects the whole batch for unavailable employee %s', async key => {
  const res = await save(set(one, 'A', uuid(10)), clear(key, uuid(11)))
  expect(res.statusCode).toBe(403)
  expect(rpc).not.toHaveBeenCalled()
})

it('checks permission, tenant, warehouse, date, code, explicit operations and duplicate keys', async () => {
  const c = set(one, 'A', uuid(10))
  const body = { date, changes: [c] }
  expect((await post(body, { viewer: 'yes' })).statusCode).toBe(403)
  expect((await post(body, { 'x-company-id': other })).statusCode).toBe(403)
  expect((await post({ ...body, warehouse_id: other })).statusCode).toBe(403)
  expect((await post({ ...body, company_id: other })).statusCode).toBe(400)
  expect((await post({ ...body, date: '2026-02-30' })).statusCode).toBe(400)
  expect((await save({ ...c, status: 'UNKNOWN' })).statusCode).toBe(400)
  expect((await save({ ...c, status: undefined })).statusCode).toBe(400)
  expect((await save({ ...clear(one, uuid(10)), expected: null })).statusCode).toBe(400)
  expect((await save(c, clear(one, uuid(10)))).statusCode).toBe(400)
  expect((await save(c, c)).statusCode).toBe(400)
  expect(rpc).not.toHaveBeenCalled()
})

it('requires a refresh or update for old APK payloads and unversioned edits', async () => {
  for (const payload of [{ date, marks: [{ employee_id: one, status: 'A' }] },
    { date, changes: [{ employee_id: one, warehouse_id: site, op: 'set', status: 'A' }] }]) {
    const res = await post(payload)
    expect(res.statusCode).toBe(428)
    expect(res.json().error).toMatch(/update the app/)
  }
  expect(rpc).not.toHaveBeenCalled()
})

it.each(['missing', 'partial', 'network', 'lookup', 'truncated'] as const)('never confirms an unsafe %s result', async failure => {
  mode = failure
  const res = await save(set(one, 'A', uuid(10)))
  expect(res.statusCode).toBe(503)
  expect(res.body).not.toContain('private detail')
  if (mode === 'lookup' || mode === 'truncated') {
    expect((await day()).statusCode).toBe(503)
    expect(rpc).not.toHaveBeenCalled()
  }
})

it('keeps the review draft conditional for every writer and every mutation', () => {
  const sql = readFileSync(new URL('../../docs/attendance-register.review.sql', import.meta.url), 'utf8')
  expect(sql).toContain('BEFORE INSERT OR UPDATE ON public.attendance_records')
  expect(sql).toContain('NEW.revision := gen_random_uuid()')
  expect(sql).toContain('ON CONFLICT (employee_id, date) DO NOTHING')
  expect(sql.match(/AND revision = change.expected/g)).toHaveLength(2)
  expect(sql).toContain('IF NOT FOUND OR')
  expect(sql).toContain("RAISE SQLSTATE 'PT409'")
})
