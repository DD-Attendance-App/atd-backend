import ExcelJS from 'exceljs'
import Fastify from 'fastify'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { getDb } from '../db/supabase.js'
import { computeEmployeeSalary } from '../services/salary.js'
import { dashboardRoutes } from './dashboard.js'
import { employeePortalRoutes } from './employee-portal.js'
import { employeeHistoryRoutes } from './employee-history.js'
import { reportRoutes } from './reports.js'
import { salaryRoutes } from './salary.js'

vi.mock('../db/supabase.js', () => ({ getDb: vi.fn() }))
const env = vi.hoisted(() => ({ TENANT_MODE: true }))
vi.mock('../config.js', () => ({ env }))

const first = '10000000-0000-4000-8000-000000000001'
const second = '10000000-0000-4000-8000-000000000002'
const outside = '10000000-0000-4000-8000-000000000003'
const inactive = '10000000-0000-4000-8000-000000000004'
const foreign = '10000000-0000-4000-8000-000000000005'
const unknown = '10000000-0000-4000-8000-000000000006'
const period = { month: 4, year: 2026 }
const employee = (id: string, company_id = 'A', warehouse_id = 'site', is_active = true) => ({
  id, company_id, warehouse_id, is_active, emp_code: id.slice(-2), name: 'Fixture', monthly_salary: 26000,
})
const rate = (company_id: string, fixed_amount: number, is_active = true) => ({
  company_id, code: 'OT', calc_type: 'ot_fixed', fixed_amount, multiplier: 1, is_active,
})

type Row = Record<string, unknown>
type Read = { table: string; eq: Row; in: Record<string, unknown[]>; offset: number; columns: string }
let rows: Record<string, Row[]>
let reads: Read[]
let writes: { table: string; row: Row }[]
let fail: (q: Read) => 'returned' | 'thrown' | 'missingTable' | undefined
let cap: number
let confirmationCap: number
let company: string | null
let sites: string[]
let platform: boolean

// Apply the real filters and model a server cap smaller than the requested page.
function from(table: string) {
  const q: Read = { table, eq: {}, in: {}, columns: '', offset: 0 }
  let single = false
  let head = false
  let exact = false
  let limit = Infinity
  let payload: Row[] | undefined
  let mutation: Row | undefined
  const bounds: ((r: Row) => boolean)[] = []
  async function execute() {
    reads.push(q)
    if (payload) for (const row of payload) writes.push({ table, row })
    const mode = fail(q)
    if (mode === 'missingTable') return { data: null, error: { message: 'relation company_members does not exist' } }
    if (mode === 'thrown') throw new Error('private detail')
    if (mode === 'returned') return { data: null, error: { message: 'private detail' }, count: null }
    const matches = payload ?? rows[table].filter(row =>
      Object.entries(q.eq).every(([key, value]) => row[key] === value)
      && Object.entries(q.in).every(([key, ids]) => ids.includes(row[key]))
      && bounds.every(test => test(row)))
    if (mutation) for (const row of matches) writes.push({ table, row: { ...row, ...mutation } })
    const pageSize = payload ? confirmationCap : table === 'employees' ? cap : Infinity
    const data = matches.slice(q.offset, q.offset + Math.min(limit, pageSize))
    return { data: head ? null : single ? data[0] ?? null : data, count: exact ? matches.length : null, error: null }
  }
  const query = {
    select(columns: string, opts?: { count?: string; head?: boolean }) {
      q.columns = columns
      exact = opts?.count === 'exact'
      head = !!opts?.head
      return query
    },
    eq(key: string, value: unknown) { q.eq[key] = value; return query },
    in(key: string, values: unknown[]) { q.in[key] = values; return query },
    gte(key: string, value: string) { bounds.push(row => String(row[key]) >= value); return query },
    lte(key: string, value: string) { bounds.push(row => String(row[key]) <= value); return query },
    order() { return query },
    limit(size: number) { limit = size; return query },
    range(start: number, end: number) { q.offset = start; limit = end - start + 1; return query },
    single() { single = true; return query },
    maybeSingle() { single = true; return query },
    update(values: Row) { mutation = values; return query },
    delete() { mutation = {}; return query },
    upsert(input: Row | Row[]) { payload = Array.isArray(input) ? input : [input]; return query },
    then(resolve: (v: unknown) => void, reject: (err: unknown) => void) { return execute().then(resolve, reject) },
  }
  return query
}

const rpc = vi.fn(async (name: string, args: Record<string, unknown>) => {
  if (name !== 'upsert_payroll_month_v1') {
    return { data: null, error: { message: `unknown rpc ${name}`, code: 'PGRST202' } }
  }
  const row = (args.p_row ?? {}) as Record<string, unknown>
  writes.push({
    table: 'monthly_salary',
    row: {
      employee_id: args.p_employee_id,
      company_id: args.p_company_id,
      month: args.p_month,
      year: args.p_year,
      payable_amount: row.payable_amount,
    },
  })
  return { data: row, error: null }
})

const app = Fastify()
app.decorate('authenticateAdmin', async req => {
  req.admin = {
    id: 'admin', role: 'admin', permissions: ['salary:edit', 'reports:export'], is_super_admin: platform,
    company_id: company, company_ids: company ? [company] : [], company_role: 'admin', warehouse_ids: sites,
  }
})
app.decorate('requirePermission', () => async () => {})
app.decorate('authenticateEmployee', async req => {
  req.employee = { id: foreign, emp_code: 'E', name: 'Fixture', role: 'employee' }
})
app.register(employeePortalRoutes)
app.register(dashboardRoutes)
app.register(employeeHistoryRoutes)
app.register(reportRoutes)
app.register(salaryRoutes)
afterAll(() => app.close())

beforeEach(() => {
  env.TENANT_MODE = true
  reads = []
  writes = []
  fail = () => undefined
  cap = Infinity
  confirmationCap = Infinity
  company = 'A'
  sites = ['site']
  platform = false
  rows = {
    company_members: [{ company_id: 'A', user_id: 'admin', role: 'admin', is_active: true }],
    companies: [{ id: 'A', status: 'active', salary_working_days: 26 }],
    warehouses: [{ id: 'site', company_id: 'A', name: 'Fixture', code: 'S' }],
    employees: [employee(first), employee(second), employee(outside, 'A', 'other'), employee(inactive, 'A', 'site', false), employee(foreign, 'B')],
    attendance_settings: [rate('A', 100), rate('B', 700), rate('A', 999, false)],
    attendance_records: [
      ...[first, second, foreign].map(employee_id => ({
        ...period, employee_id, company_id: employee_id === foreign ? 'B' : 'A', date: '2026-04-01', status: 'OT',
      })),
      { employee_id: first, company_id: 'A', date: '2026-01-01', status: 'L' },
      { employee_id: second, company_id: 'B', date: '2026-01-01', status: 'L' },
    ],
    leave_bonus_rules: [{
      id: 'rule', company_id: 'A', period_start: '2026-01-01', period_end: '2026-12-31',
      max_leave_days: 0, count_statuses: ['L'], bonus_amount: 500, is_active: true,
    }],
    employee_period_bonuses: [], attendance_requests: [],
    monthly_salary: [], advance_payments: [], employee_type_overrides: [], employee_bank_details: [],
  }
  rpc.mockClear()
  vi.mocked(getDb).mockReturnValue({ from, rpc } as unknown as ReturnType<typeof getDb>)
})

function salary(employeeId: string, companyId?: string | null) {
  return computeEmployeeSalary({ employeeId, companyId, ...period })
}

describe('company attendance rules', () => {
  it.each([false, true])('uses the employee company with reversed rows = %s', async reverse => {
    if (reverse) rows.attendance_settings.reverse()
    expect((await salary(first, 'A')).payableAmount).toBe(26100)
    expect((await salary(foreign)).payableAmount).toBe(26700)
    expect(reads.filter(q => q.table === 'attendance_settings').map(q => q.eq)).toEqual([
      { company_id: 'A', is_active: true }, { company_id: 'B', is_active: true },
    ])
    expect(reads.find(q => q.table === 'employees')?.columns).toContain('company_id')
  })

  it('keeps zero rates and per-employee overrides, including zero', async () => {
    rows.attendance_settings[0].fixed_amount = 0
    rows.employee_type_overrides = [
      { employee_id: second, type_code: 'OT', override_amount: 350 },
      { employee_id: foreign, type_code: 'OT', override_amount: 0 },
    ]
    expect((await salary(first)).payableAmount).toBe(26000)
    expect((await salary(second)).payableAmount).toBe(26350)
    expect((await salary(foreign)).payableAmount).toBe(26000)
  })

  it.each(['missing', 'mismatch', 'no admin company', 'duplicate', 'inactive only'])('rejects %s', async mode => {
    if (mode === 'missing') rows.employees[0].company_id = null
    if (mode === 'duplicate') rows.attendance_settings.push(rate('A', 500))
    if (mode === 'inactive only') rows.attendance_settings[0].is_active = false
    await expect(salary(first, mode === 'mismatch' ? 'B' : mode === 'no admin company' ? null : 'A'))
      .rejects.toThrow('Unable to load salary data')
  })

  it.each(['returned', 'thrown'] as const)('stops the actual export on a %s rules error for employee two', async mode => {
    let rules = 0
    fail = q => q.table === 'attendance_settings' && q.eq.is_active && ++rules === 2 ? mode : undefined
    const res = await app.inject('/api/admin/reports?type=full&month=4&year=2026')
    expect(rules).toBe(2)
    expect(res.statusCode).toBe(500)
    expect(res.headers['content-disposition']).toBeUndefined()
    expect(res.json()).toEqual({ error: 'Unable to prepare the report. Please retry.' })
  })

  it('exports day amounts using the same scoped rate and override as payroll', async () => {
    rows.employee_type_overrides.push({ employee_id: second, type_code: 'OT', override_amount: 0 })
    const res = await app.inject('/api/admin/reports?type=full&month=4&year=2026')
    expect(res.statusCode).toBe(200)
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(res.rawPayload as unknown as ExcelJS.Buffer)
    const sheet = wb.getWorksheet('Day Amounts')!
    expect(sheet.getCell('E5').value).toBe(1100)
    expect(sheet.getCell('E6').value).toBe(1000)
    expect(wb.getWorksheet('Attendance Types')!.rowCount).toBe(6)
    expect(reads.filter(q => q.table === 'attendance_settings').every(q => q.eq.company_id === 'A')).toBe(true)
  })

  it('keeps the authenticated employee on their stored company without an admin context', async () => {
    const res = await app.inject('/api/employee/salary?month=4&year=2026')
    expect(res.statusCode).toBe(200)
    expect(res.json().salary.payableAmount).toBe(26700)
  })

  it('applies the company to dashboard and salary totals, and to saved payroll', async () => {
    platform = true
    const dash = await app.inject('/api/admin/dashboard')
    expect(dash.statusCode).toBe(200)
    expect(dash.json().kpis.totalEmp).toBe(3)
    const list = await app.inject('/api/admin/salary?month=4&year=2026')
    expect(list.statusCode).toBe(200)
    expect(list.json().summaries.map((s: { employee: { id: string } }) => s.employee.id)).toEqual([first, second, outside])
    // The dashboard and salary list each read company rates once for all three employees.
    expect(reads.filter(q => q.table === 'attendance_settings')).toHaveLength(2)
    const preview = await app.inject('/api/admin/salary/' + first + '?month=4&year=2026')
    const res = await app.inject({
      method: 'POST', url: '/api/admin/salary/' + first,
      payload: { ...period, expected_payroll_preview_fingerprint: preview.json().salary.payrollPreviewFingerprint },
    })
    expect(res.statusCode).toBe(200)
    expect(writes).toMatchObject([{ table: 'monthly_salary', row: { employee_id: first, company_id: 'A', payable_amount: 26100 } }])
    expect(reads.filter(q => q.table === 'attendance_settings').every(q => q.eq.company_id === 'A')).toBe(true)
  })

  it('blocks a conflicting company before a salary upsert even for a platform admin', async () => {
    platform = true
    const res = await app.inject({ method: 'POST', url: '/api/admin/salary/' + foreign, payload: period })
    expect(res.statusCode).toBeGreaterThanOrEqual(400)
    expect(writes).toEqual([])
  })
})

function compute(payload: Record<string, unknown>) {
  return app.inject({ method: 'POST', url: '/api/admin/leave-bonus-rules/rule/compute', payload })
}

describe('company leave bonus computation', () => {
  it('treats the UI payload {} as all active employees in the authorized warehouses, even across capped pages', async () => {
    cap = 1
    const res = await compute({})
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({ count: 2, results: [
      { employee_id: first, leave_days: 1, bonus_amount: 0, eligible: false },
      { employee_id: second, leave_days: 0, bonus_amount: 500, eligible: true },
    ] })
    expect(writes.map(w => w.row.employee_id)).toEqual([first, second])
    for (const w of writes) expect(w).toMatchObject({
      table: 'employee_period_bonuses', row: { company_id: 'A', rule_id: 'rule' },
    })
    for (const q of reads.filter(q => ['employees', 'attendance_records', 'leave_bonus_rules'].includes(q.table))) {
      expect(q.eq.company_id).toBe('A')
      if (q.table === 'employees') expect(q.in.warehouse_id).toEqual(['site'])
    }
  })

  it('also scopes omitted IDs on a request with no body', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/admin/leave-bonus-rules/rule/compute' })
    expect(res.statusCode).toBe(200)
    expect(writes.map(w => w.row.employee_id)).toEqual([first, second])
  })

  it('keeps an unrestricted warehouse selection inside one company', async () => {
    platform = true
    expect((await compute({})).json().count).toBe(3)
    expect(writes.map(w => w.row.employee_id)).toEqual([first, second, outside])
  })

  it.each(['explicit empty', 'no active employees'])('writes nothing for %s', async mode => {
    if (mode === 'no active employees') rows.employees = [employee(foreign, 'B')]
    const res = await compute(mode === 'explicit empty' ? { employee_ids: [] } : {})
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ count: 0, results: [] })
    expect(writes).toEqual([])
  })

  it.each([[second], [second, second]])('computes the valid subset once for %s', async (...ids) => {
    const res = await compute({ employee_ids: ids })
    expect(res.statusCode).toBe(200)
    expect(res.json().count).toBe(1)
    expect(writes.map(w => w.row.employee_id)).toEqual([second])
  })

  it.each([foreign, outside, inactive, unknown, 'invalid'])('rejects the entire set containing %s', async invalid => {
    const res = await compute({ employee_ids: [first, invalid] })
    expect(res.statusCode).toBeGreaterThanOrEqual(400)
    expect(writes).toEqual([])
  })

  it.each([{ employee_ids: null }, { employee_ids: 'bad' }, { employeeIds: [first] }])('rejects malformed input %j', async payload => {
    expect((await compute(payload)).statusCode).toBe(400)
    expect(writes).toEqual([])
  })

  it.each(['foreign rule', 'no company', 'no warehouse', 'conflicting context'])('rejects %s', async mode => {
    if (mode === 'foreign rule') rows.leave_bonus_rules[0].company_id = 'B'
    if (mode === 'no company') { company = null; rows.company_members = [] }
    if (mode === 'no warehouse') sites = []
    if (mode === 'conflicting context') company = 'B'
    expect((await compute({})).statusCode).toBeGreaterThanOrEqual(400)
    expect(writes).toEqual([])
  })

  it.each(['returned', 'thrown'] as const)('stops before writing on a %s lookup failure', async mode => {
    for (const table of ['leave_bonus_rules', 'employees', 'attendance_records']) {
      fail = q => q.table === table && (table !== 'attendance_records' || q.eq.employee_id === second) ? mode : undefined
      const res = await compute({})
      expect(res.statusCode).toBe(500)
      expect(res.body).not.toContain('private detail')
      expect(writes).toEqual([])
    }
  })

  it('rejects a prematurely empty page when the exact count is nonzero', async () => {
    cap = 0
    expect((await compute({})).statusCode).toBe(500)
    expect(writes).toEqual([])
  })

  it('reports an incomplete write confirmation without claiming how many were saved', async () => {
    confirmationCap = 1
    const res = await compute({})
    expect(res.statusCode).toBe(500)
    expect(res.json().error).toContain('Check results')
    expect(res.json().count).toBeUndefined()
    expect(writes.map(w => w.row.employee_id)).toEqual([first, second])
  })

  it('does not write a partial selection when a later page fails', async () => {
    cap = 1
    fail = q => q.table === 'employees' && q.offset > 0 ? 'returned' : undefined
    expect((await compute({})).statusCode).toBe(500)
    expect(writes).toEqual([])
  })

  it.each(['returned', 'thrown'] as const)('reports a %s write failure without a success count', async mode => {
    fail = q => q.table === 'employee_period_bonuses' ? mode : undefined
    const res = await compute({ employee_ids: [second] })
    expect(res.statusCode).toBe(500)
    expect(res.json().count).toBeUndefined()
    expect(res.body).not.toContain('private detail')
    expect(writes.map(w => w.row.employee_id)).toEqual([second])
  })
})

describe('leave bonus access', () => {
  it('scopes bonus rules and the results query by ownership and warehouse', async () => {
    rows.leave_bonus_rules.push({ id: 'other', company_id: 'B', is_active: true })
    const rules = await app.inject('/api/admin/leave-bonus-rules')
    expect(rules.json().rules.map((r: Row) => r.id)).toEqual(['rule'])
    const results = await app.inject('/api/admin/leave-bonus-rules/rule/results')
    expect(results.statusCode).toBe(200)
    const query = reads.find(q => q.table === 'employee_period_bonuses')
    expect(query?.eq).toMatchObject({
      company_id: 'A', rule_id: 'rule', 'employees.company_id': 'A', 'leave_bonus_rules.company_id': 'A',
    })
    expect(query?.in['employees.warehouse_id']).toEqual(['site'])
    expect(query?.columns).toContain('employees!inner')
    expect(query?.columns).toContain('leave_bonus_rules!inner')
  })

  it('limits employee bonus history and active rules to the stored company', async () => {
    const res = await app.inject('/api/employee/leave-bonus')
    expect(res.statusCode).toBe(200)
    expect(res.json().activeRules).toEqual([])
    expect(reads.find(q => q.table === 'employee_period_bonuses')?.eq).toMatchObject({
      employee_id: foreign, company_id: 'B', 'leave_bonus_rules.company_id': 'B',
    })
  })

  it.each(['PATCH', 'DELETE'] as const)('scopes rule %s by both ID and company', async method => {
    const url = '/api/admin/leave-bonus-rules/rule'
    const payload = { label: 'Updated' }
    const ok = await app.inject({ method, url, payload })
    expect(ok.statusCode).toBe(200)
    expect(reads.find(q => q.table === 'leave_bonus_rules')?.eq).toEqual({ id: 'rule', company_id: 'A' })
    expect(writes).toHaveLength(1)
    rows.leave_bonus_rules[0].company_id = 'B'
    const foreignRes = await app.inject({ method, url, payload })
    expect(foreignRes.statusCode).toBe(404)
    expect(writes).toHaveLength(1)
  })

  it.each(['PATCH', 'DELETE', 'POST'] as const)('blocks legacy unscoped %s requests', async method => {
    env.TENANT_MODE = false
    company = null
    fail = q => q.table === 'company_members' ? 'missingTable' : undefined
    const url = '/api/admin/leave-bonus-rules/rule' + (method === 'POST' ? '/compute' : '')
    const res = await app.inject({ method, url, payload: {} })
    expect(res.statusCode).toBe(403)
    expect(reads.some(q => q.table === 'leave_bonus_rules')).toBe(false)
    expect(writes).toEqual([])
  })

  it.each(['POST', 'PATCH', 'DELETE'] as const)('requires matching company scope for rule %s', async method => {
    company = 'B'
    const url = '/api/admin/leave-bonus-rules' + (method === 'POST' ? '' : '/rule')
    const res = await app.inject({ method, url, payload: {} })
    expect(res.statusCode).toBe(403)
    expect(reads.some(q => q.table === 'leave_bonus_rules')).toBe(false)
  })
})
