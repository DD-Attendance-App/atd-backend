import Fastify from 'fastify'
import { readFileSync } from 'node:fs'
import { afterAll, beforeEach, expect, it, vi } from 'vitest'
import { getDb } from '../db/supabase.js'
import { can } from '../lib/permissions.js'
import { attendanceRoutes } from './attendance.js'
import { requestRoutes } from './requests.js'

vi.mock('../db/supabase.js', () => ({ getDb: vi.fn() }))
vi.mock('../config.js', () => ({ env: { TENANT_MODE: true } }))

const uuid = (n: number) => '10000000-0000-4000-8000-' + String(n).padStart(12, '0')
const [company, site, employee, requestId, reviewer, second, other] = [1, 2, 3, 4, 5, 6, 7].map(uuid)
const first = '2024-02-28'
const middle = '2024-02-29'
const last = '2024-03-01'
const original = {
  id: requestId, company_id: company, employee_id: employee, request_type: 'leave',
  date_from: first, date_to: last as string | null, status: 'pending', requested_status: null as string | null,
  ot_hours: null as number | null, reason: 'Fixture', reviewed_by: null as string | null,
  reviewed_at: null as string | null, review_note: null as string | null,
}
const person = {
  id: employee, name: 'Fixture', company_id: company, warehouse_id: site, is_active: true,
  joining_date: '2020-01-01', warehouses: { company_id: company },
}
type Mark = { status: string; revision: string; ot_hours: number | null; notes?: string }
type Row = Record<string, unknown>
let request: typeof original
let emp: typeof person
let records: Map<string, Mark>
let additionalRequest: typeof original | undefined
let fail: string
let serial: number
let commits: number
let beforeWrite: () => void

function from(table: string) {
  const filters: ((row: Row) => boolean)[] = []
  let one = false
  let offset = 0
  const q = {
    select: () => q, order: () => q, or: () => q,
    eq(key: string, value: unknown) {
      if (table !== 'employees' || !key.includes('.')) filters.push(r => r[key] === value)
      return q
    },
    in(key: string, values: unknown[]) { filters.push(r => values.includes(r[key])); return q },
    gte(key: string, value: string) { filters.push(r => String(r[key]) >= value); return q },
    lte(key: string, value: string) {
      if (!key.includes('.')) filters.push(r => String(r[key]) <= value)
      return q
    },
    maybeSingle() { one = true; return q },
    range(start: number) { offset = start; return q },
    then(resolve: (v: unknown) => void) {
      const tables: Record<string, Row[]> = {
        companies: [{ id: company, status: 'active' }],
        company_members: [reviewer, second].map(user_id => ({ user_id, company_id: company, role: 'admin', is_active: true })),
        attendance_requests: [{ ...request, employees: emp, 'employees.company_id': emp.company_id, 'employees.warehouse_id': emp.warehouse_id }],
        attendance_records: [...records].map(([date, m]) => ({ date, ...m, company_id: company, employee_id: employee })),
        attendance_settings: [{ code: 'A', company_id: company, is_active: true }],
        employees: [{
          ...emp, attendance_records: records.has(first) ? [{ ...records.get(first), company_id: company }] : [],
          attendance_requests: request.status === 'approved' ? [{ id: requestId }] : [], monthly_salary: [],
        }],
      }
      if (additionalRequest) {
        tables.attendance_requests.push({
          ...additionalRequest, employees: { ...emp, id: additionalRequest.employee_id },
          'employees.company_id': company, 'employees.warehouse_id': site,
        })
        // This record belongs to the wrong company and cannot verify the second request.
        tables.attendance_records.push({
          employee_id: additionalRequest.employee_id, date: first, company_id: other,
          status: 'L', revision: uuid(501), ot_hours: null,
        })
      }
      const matches = tables[table].filter(row => filters.every(fn => fn(row)))
      let data = matches.slice(offset)
      if (table === 'attendance_records') {
        if (fail === 'read') return resolve({ error: { message: 'private' } })
        data = data.slice(0, 1).map(({ employee_id, date, status, revision, ot_hours }) => ({ employee_id, date, status, revision, ot_hours }))
      }
      resolve({ data: one ? data[0] : data, count: matches.length, error: null })
    },
  }
  return q
}

const conflict = { error: { code: 'PT409', message: 'stale', details: employee } }
const error = { error: { code: 'XX000', message: 'private detail' } }
type Args = {
  p_expected: { marks: Record<string, Mark> }
  p_reviewer: string; p_decision: string; p_note: string | null
  p_date: string; p_changes: { expected: string | null; status: string }[]
}

// Model a serialized commit boundary. Only publish the staged map after every
// date and the decision succeed. No database or production callers are used.
const rpc = vi.fn(async (name: string, args: Args) => {
  if (name === 'save_attendance_day_v1') {
    const old = records.get(args.p_date)
    const [c] = args.p_changes
    if (request.status === 'approved' || (old?.revision ?? null) !== c.expected) return conflict
    const mark = { ...old, status: c.status, revision: uuid(++serial), ot_hours: old?.ot_hours ?? null }
    records.set(args.p_date, mark)
    return { data: [{ employee_id: employee, ...mark }] }
  }
  if (name !== 'review_attendance_request_v1') throw new Error('Unexpected write')
  if (fail === 'missing') return { error: { code: 'PGRST202' } }
  await new Promise<void>(resolve => setImmediate(resolve))
  beforeWrite()
  if (request.status !== 'pending') return conflict
  const next = new Map(records)
  let applied = 0
  if (args.p_decision === 'approved') {
    const code = request.requested_status ?? (request.request_type === 'half_day' ? 'H' : request.request_type === 'ot_claim' ? 'OT' : 'L')
    const end = request.date_to ?? request.date_from
    for (let time = Date.parse(request.date_from); time <= Date.parse(end); time += 86400000) {
      const date = new Date(time).toISOString().slice(0, 10)
      if (fail === 'day two' && applied === 1) return error
      if (fail === 'overlap' || (fail === 'locked' && date === last)) return conflict
      const old = next.get(date)
      if (old?.revision !== args.p_expected.marks[date]?.revision) return conflict
      next.set(date, {
        ...old, status: code, revision: uuid(++serial),
        ot_hours: (request.request_type === 'ot_claim' ? request.ot_hours : null) ?? old?.ot_hours ?? null,
      })
      applied++
    }
  }
  if (fail === 'decision') return error
  records = next
  commits++
  request = {
    ...request, status: args.p_decision, reviewed_by: args.p_reviewer, review_note: args.p_note,
    reviewed_at: '2026-04-20T12:00:00Z',
  }
  if (fail === 'lost') throw new Error('Lost acknowledgement')
  return { data: {
    request_id: requestId, reviewed_by: request.reviewed_by, reviewed_at: request.reviewed_at,
    status: request.status, applied: fail === 'short' ? applied - 1 : applied,
  } }
})

const app = Fastify()
app.decorate('authenticateAdmin', async req => {
  req.admin = {
    id: req.headers.second ? second : reviewer, role: req.headers.viewer ? 'viewer' : 'admin',
    permissions: ['requests:view', 'requests:review'], is_super_admin: false, warehouse_ids: [site],
    company_id: company, company_ids: [company], company_role: 'admin',
  }
})
app.decorate('authenticateEmployee', async req => {
  req.employee = { id: employee, role: 'employee', emp_code: 'E', name: 'Fixture' }
})
app.decorate('requirePermission', permission => async (req, reply) => {
  if (!can(req.admin!.role, permission)) reply.code(403).send({ error: 'Forbidden' })
})
app.register(requestRoutes)
app.register(attendanceRoutes)
afterAll(() => app.close())
beforeEach(() => {
  request = { ...original }
  additionalRequest = undefined
  emp = { ...person }
  records = new Map([[first, { status: 'P', revision: uuid(77), notes: 'keep', ot_hours: 2 }]])
  fail = ''
  serial = 100
  commits = 0
  beforeWrite = () => {}
  rpc.mockClear()
  vi.mocked(getDb).mockReturnValue({ from, rpc } as unknown as ReturnType<typeof getDb>)
})
const url = '/api/admin/requests/' + requestId
const preview = (headers = {}) => app.inject({ method: 'GET', url: url + '/review', headers })
async function snapshot() {
  const res = await preview()
  expect(res.statusCode).toBe(200)
  return res.json().expected
}
const decide = (expected: Row, decision = 'approved', headers = {}) =>
  app.inject({ method: 'PATCH', url, headers, payload: { decision, expected, review_note: 'Reviewed' } })
const manual = (expected: string | null) => app.inject({
  method: 'POST', url: '/api/admin/attendance/bulk',
  payload: { date: first, warehouse_id: site, changes: [{ employee_id: employee, warehouse_id: site, expected, status: 'A', op: 'set' }] },
})

it('confirms every inclusive day across leap day and month end, preserving notes and hours', async () => {
  const before = await snapshot()
  const response = await decide(before)
  expect(response.statusCode).toBe(200)
  expect(response.json().outcome).toMatchObject({ request_id: requestId, status: 'approved', applied: 3, reviewed_by: reviewer })
  expect(request).toMatchObject({ review_note: 'Reviewed', status: 'approved', reviewed_by: reviewer })
  expect([...records.keys()]).toEqual([first, middle, last])
  expect([...records.values()].map(m => m.status)).toEqual(['L', 'L', 'L'])
  expect(records.get(first)).toMatchObject({ notes: 'keep', ot_hours: 2 })
  expect(records.get(first)?.revision).not.toBe(before.marks[first].revision)
  expect(rpc).toHaveBeenCalledExactlyOnceWith('review_attendance_request_v1', expect.objectContaining({
    p_company: company, p_reviewer: reviewer, p_warehouses: [site], p_request: requestId, p_expected: before,
  }))
})

it.each(['day two', 'decision', 'locked', 'overlap', 'missing', 'read'])('fails closed on %s', async failure => {
  const before = await snapshot()
  const prior = structuredClone(records)
  fail = failure
  const response = await decide(before)
  expect(response.statusCode).toBe(['locked', 'overlap'].includes(fail) ? 409 : ['missing', 'read'].includes(fail) ? 503 : 502)
  expect(response.body).not.toContain('private')
  expect(records).toEqual(prior)
  expect(request).toEqual(original)
  expect(commits).toBe(0)
  expect(rpc).toHaveBeenCalledTimes(fail === 'read' ? 0 : 1)
})

it.each(['approved', 'rejected'])('allows one winner when approval competes with %s', async decision => {
  const before = await snapshot()
  const results = await Promise.all([decide(before), decide(before, decision, { second: 'yes' })])
  expect(results.map(r => r.statusCode).sort()).toEqual([200, 409])
  expect(commits).toBe(1)
  const winner = results.find(r => r.statusCode === 200)!.json().outcome
  expect(request.status).toBe(winner.status)
  expect(request.reviewed_by).toBe(winner.reviewed_by)
  expect(records.size).toBe(winner.status === 'approved' ? 3 : 1)
})

it('rejects without touching attendance and prevents reversal', async () => {
  const previous = structuredClone(records)
  const before = await snapshot()
  const res = await decide(before, 'rejected')
  expect(res.json().outcome).toMatchObject({ status: 'rejected', applied: 0 })
  expect((await decide(before)).statusCode).toBe(409)
  expect(records).toEqual(previous)
  expect(rpc).toHaveBeenCalledTimes(1)
})

it.each(['lost', 'short'])('reconciles a %s response through a scoped read and prevents duplicate OT', async mode => {
  Object.assign(request, { request_type: 'ot_claim', ot_hours: 3.5, date_to: null })
  const before = await snapshot()
  fail = mode
  expect((await decide(before)).statusCode).toBe(502)
  expect((await preview()).json().outcome).toMatchObject({ status: 'approved', applied: 1, reviewed_by: reviewer })
  expect((await decide(before)).statusCode).toBe(409)
  expect(records.get(first)).toMatchObject({ status: 'OT', ot_hours: 3.5, notes: 'keep' })
  expect(commits).toBe(1)
  expect(rpc).toHaveBeenCalledTimes(1)
})

it.each(['/api/admin/requests?status=approved', '/api/employee/requests'])(
  'checks approval badges in %s against all days without modifying history', async path => {
    await decide(await snapshot())
    const approved = async () => (await app.inject(path)).json().requests[0]
    expect(await approved()).toMatchObject({ status: 'approved', attendance_verified: true })
    fail = 'read'
    expect((await approved()).attendance_verified).toBe(false)
    fail = ''
    records.delete(middle)
    expect(await approved()).toMatchObject({ status: 'approved', attendance_verified: false })
    expect((await preview()).json().outcome).toBeNull()
    expect(records.size).toBe(2)
    expect(rpc).toHaveBeenCalledTimes(1)
  })

it('keeps approval verification separate by employee and company across paged marks', async () => {
  expect((await decide(await snapshot())).statusCode).toBe(200)
  additionalRequest = { ...request, id: uuid(23), employee_id: uuid(24), date_to: null }
  const list = await app.inject('/api/admin/requests?status=approved')
  expect(list.json().requests).toMatchObject([
    { id: requestId, attendance_verified: true },
    { id: uuid(23), attendance_verified: false },
  ])
})

it('does not verify an older partial approval', async () => {
  Object.assign(request, { status: 'approved', reviewed_by: reviewer, reviewed_at: '2026-04-20T12:00:00Z' })
  expect((await preview()).json().outcome).toBeNull()
})

it.each([['half_day', null, 'H'], ['correction', '2OT', '2OT'], ['ot_claim', null, 'OT']])(
  'preserves %s rules at year end', async (request_type, requested_status, code) => {
    Object.assign(request, { request_type, requested_status, date_from: '2025-12-31', date_to: '2026-01-01' })
    const res = await decide(await snapshot())
    expect(res.json().outcome.applied).toBe(2)
    expect(records.get('2025-12-31')?.status).toBe(code)
    expect(records.get('2026-01-01')?.status).toBe(code)
  })

it.each([true, false])('protects a manual edit before approval and stale drafts after approval, existing = %s', async existing => {
  if (!existing) records.clear()
  const before = await snapshot()
  expect((await manual(existing ? uuid(77) : null)).statusCode).toBe(200)
  expect((await decide(before)).statusCode).toBe(409)
  expect(records.get(first)?.status).toBe('A')
  const current = await snapshot()
  expect((await decide(current)).statusCode).toBe(200)
  expect((await manual(current.marks[first].revision)).statusCode).toBe(409)
  expect(records.get(first)?.status).toBe('L')
})

it('protects approval from a register draft originally opened on a blank day', async () => {
  records.clear()
  const before = await snapshot()
  expect(before.marks).toEqual({})
  expect((await decide(before)).statusCode).toBe(200)
  const after = structuredClone(records)
  expect((await manual(null)).statusCode).toBe(409)
  expect(records).toEqual(after)
  expect(records.get(first)?.status).toBe('L')
})

it.each([first, middle])('preserves the winning edit during a late race on %s', async date => {
  const before = await snapshot()
  beforeWrite = () => { records.set(date, { status: 'A', ot_hours: null, revision: uuid(91) }) }
  expect((await decide(before)).statusCode).toBe(409)
  expect(records.get(date)?.status).toBe('A')
  expect(request.status).toBe('pending')
})

it.each(['company', 'employee company', 'warehouse', 'warehouse company', 'inactive', 'role'])(
  'blocks details and decisions for invalid %s', async mode => {
    const before = await snapshot()
    if (mode === 'company') request.company_id = other
    if (mode === 'employee company') emp.company_id = other
    if (mode === 'warehouse') emp.warehouse_id = other
    if (mode === 'warehouse company') emp.warehouses = { company_id: other }
    if (mode === 'inactive') emp.is_active = false
    const headers = mode === 'role' ? { viewer: 'true' } : {}
    expect((await preview(headers)).statusCode).toBe(mode === 'role' ? 403 : 404)
    expect((await decide(before, 'approved', headers)).statusCode).toBe(mode === 'role' ? 403 : 404)
    if (mode !== 'role') expect((await app.inject('/api/admin/requests')).json().requests).toEqual([])
    expect(rpc).not.toHaveBeenCalled()
  })

it.each([['2025-02-29', '2025-03-01'], ['2026-05-01', '2026-04-30'], ['2026-04-31', null]])(
  'rejects invalid or reversed stored dates and new requests starting %s', async (date_from, date_to) => {
    const before = await snapshot()
    Object.assign(request, { date_from, date_to })
    expect((await decide(before)).statusCode).toBe(422)
    expect((await app.inject({ method: 'POST', url: '/api/employee/requests', payload: { request_type: 'leave', date_from, date_to } })).statusCode).toBe(400)
    expect(rpc).not.toHaveBeenCalled()
  })

it('keeps ineligible dates out of pending reviews and rejects changed eligibility', async () => {
  const before = await snapshot()
  expect((await app.inject('/api/admin/requests?status=pending')).json().requests).toHaveLength(1)
  emp.joining_date = middle
  expect((await app.inject('/api/admin/requests?status=pending')).json().requests).toEqual([])
  expect((await preview()).statusCode).toBe(422)
  expect((await decide(before)).statusCode).toBe(422)
  expect(rpc).not.toHaveBeenCalled()
})

it.each(['company', 'warehouse'])('denies an unassigned %s selection before reading the request', async mode => {
  const before = await snapshot()
  const headers = mode === 'company' ? { 'x-company-id': other } : {}
  const query = mode === 'warehouse' ? '?warehouse_id=' + other : ''
  expect((await app.inject({ method: 'GET', url: url + '/review' + query, headers })).statusCode).toBe(403)
  expect((await app.inject({ method: 'PATCH', url: url + query, headers, payload: {
    expected: before, decision: 'approved',
  } })).statusCode).toBe(403)
  expect(rpc).not.toHaveBeenCalled()
})

it('requires an explicit preview and rejects altered request data', async () => {
  expect((await app.inject({ method: 'PATCH', url, payload: { status: 'approved' } })).statusCode).toBe(428)
  expect((await decide({ ...await snapshot(), ot_hours: 100 })).statusCode).toBe(409)
  expect(rpc).not.toHaveBeenCalled()
})

it('keeps the SQL proposal conditional and the decision last', () => {
  const sql = readFileSync(new URL('../../docs/request-review.review.sql', import.meta.url), 'utf8')
  expect(sql).toContain('rotate_attendance_revision_v1')
  expect(sql).toContain('ON CONFLICT (employee_id, date) DO NOTHING')
  expect(sql).toContain('AND revision = previous.revision')
  expect(sql).toContain('saved.revision IS NOT DISTINCT FROM previous.revision')
  expect(sql.indexOf('UPDATE public.attendance_requests')).toBeGreaterThan(sql.indexOf('UPDATE public.attendance_records'))
  expect(sql).toContain("AND status = 'pending'")
  expect(sql).toContain('FROM PUBLIC, anon, authenticated')
  expect(sql).not.toMatch(/EXCEPTION\s+WHEN/)
})
