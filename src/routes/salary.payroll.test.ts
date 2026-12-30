import Fastify from 'fastify'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { getDb } from '../db/supabase.js'
import { advanceRoutes } from './advances.js'
import { salaryRoutes } from './salary.js'

vi.mock('../db/supabase.js', () => ({ getDb: vi.fn() }))

const emp = '10000000-0000-4000-8000-000000000001'
const company = 'A'
const period = { month: 4, year: 2026 }

type Row = Record<string, unknown>
let rows: Record<string, Row[]>
let writes: { table: string; row: Row }[]

function from(table: string) {
  const q: { eq: Record<string, unknown>; in: Record<string, unknown[]> } = { eq: {}, in: {} }
  let single = false
  let maybeSingle = false
  let mutation: Row | undefined
  let payload: Row[] | undefined
  async function execute() {
    if (payload) {
      for (const row of payload) {
        writes.push({ table, row })
        if (table === 'monthly_salary') {
          const i = rows.monthly_salary.findIndex(r =>
            r.employee_id === row.employee_id && r.month === row.month && r.year === row.year)
          if (i >= 0) rows.monthly_salary[i] = { ...rows.monthly_salary[i], ...row }
          else rows.monthly_salary.push({ ...row })
        }
      }
    }
    const matches = (payload ?? rows[table] ?? []).filter(row =>
      Object.entries(q.eq).every(([key, value]) => row[key] === value)
      && Object.entries(q.in).every(([key, ids]) => ids.includes(row[key])))
    if (mutation) for (const row of matches) writes.push({ table, row: { ...row, ...mutation } })
    const data = single || maybeSingle ? matches[0] ?? null : matches
    return { data, error: null }
  }
  const query = {
    select: () => query,
    eq: (key: string, value: unknown) => { q.eq[key] = value; return query },
    in: () => query,
    order: () => query,
    single: () => { single = true; return query },
    maybeSingle: () => { maybeSingle = true; return query },
    upsert: (input: Row | Row[]) => { payload = Array.isArray(input) ? input : [input]; return query },
    insert: (row: Row) => { payload = [row]; return query },
    delete: () => query,
    update: (row: Row) => { mutation = row; return query },
    then: (resolve: (v: unknown) => void) => execute().then(resolve),
  }
  return query
}

const app = Fastify()
app.decorate('authenticateAdmin', async (req: { admin?: unknown }) => {
  req.admin = {
    id: 'admin', role: 'admin', permissions: ['salary:edit'], is_super_admin: false,
    company_id: company, company_ids: [company], company_role: 'admin', warehouse_ids: ['site'],
  }
})
app.decorate('requirePermission', () => async () => {})
app.register(salaryRoutes)
app.register(advanceRoutes)
afterAll(() => app.close())

beforeEach(() => {
  writes = []
  rows = {
    employees: [{
      id: emp, company_id: company, emp_code: 'E1', name: 'Fixture', monthly_salary: 26000, warehouse_id: 'site',
    }],
    companies: [{ id: company, salary_working_days: 30 }],
    attendance_records: [{
      company_id: company, employee_id: emp, month: 4, year: 2026, status: 'P', date: '2026-04-01', updated_at: '2026-04-01T00:00:00.000Z',
    }],
    advance_payments: [],
    attendance_settings: [{ company_id: company, code: 'P', calc_type: 'present', fixed_amount: 0, multiplier: 1, is_active: true }],
    employee_type_overrides: [],
    monthly_salary: [],
    warehouses: [{ id: 'site', company_id: company }],
  }
  vi.mocked(getDb).mockReturnValue({
    from,
    rpc: async (name: string, params: Record<string, unknown>) => {
      if (name === 'upsert_payroll_month_v1') {
        const row = {
          employee_id: params.p_employee_id,
          company_id: params.p_company_id,
          month: params.p_month,
          year: params.p_year,
          extra_work_amount: params.p_extra_work,
          other_deductions: params.p_other_deductions,
          paid_amount: params.p_paid_amount,
          is_finalized: params.p_is_finalized,
          ...(params.p_row as Record<string, unknown> ?? {}),
        }
        writes.push({ table: 'monthly_salary', row })
        const i = rows.monthly_salary.findIndex(r =>
          r.employee_id === row.employee_id && r.month === row.month && r.year === row.year)
        if (i >= 0) rows.monthly_salary[i] = { ...rows.monthly_salary[i], ...row }
        else rows.monthly_salary.push(row)
        return { data: row, error: null }
      }
      if (name !== 'reopen_payroll_month_v1') return { data: null, error: { message: 'unknown rpc' } }
      const row = rows.monthly_salary[0]
      if (!params.p_expected_updated_at) return { data: null, error: { message: 'Expected payroll revision is required' } }
      if (row?.updated_at !== params.p_expected_updated_at) return { data: null, error: { message: 'Payroll changed. Reload and try again.' } }
      row.is_finalized = false
      return { data: row, error: null }
    },
  } as unknown as ReturnType<typeof getDb>)
})

describe('payroll divisor and protection', () => {
  it('uses the company salary_working_days divisor', async () => {
    const res = await app.inject(`/api/admin/salary/${emp}?month=4&year=2026`)
    expect(res.statusCode).toBe(200)
    expect(res.json().salary.perDay).toBeCloseTo(26000 / 30)
    expect(res.json().salary.totalWorkingDays).toBe(30)
  })

  it('previews payable figures from a draft monthly salary without writing', async () => {
    const res = await app.inject(`/api/admin/salary/${emp}?month=4&year=2026&monthly_salary=30000`)
    expect(res.statusCode).toBe(200)
    expect(res.json().salary.employee.monthly_salary).toBe(30000)
    expect(res.json().salary.perDay).toBeCloseTo(30000 / 30)
    expect(writes).toEqual([])
  })

  it('does not preview a different base salary after the month is finalized', async () => {
    rows.monthly_salary = [{
      employee_id: emp, company_id: company, month: 4, year: 2026,
      is_finalized: true, updated_at: '2026-04-01T00:00:00.000Z',
      extra_work_amount: 0, other_deductions: 0, paid_amount: 0,
    }]
    const res = await app.inject(`/api/admin/salary/${emp}?month=4&year=2026&monthly_salary=30000`)
    expect(res.statusCode).toBe(200)
    expect(res.json().salary.employee.monthly_salary).toBe(26000)
  })

  it('rejects save when payroll is finalized', async () => {
    rows.monthly_salary = [{
      employee_id: emp, company_id: company, month: 4, year: 2026,
      is_finalized: true, updated_at: '2026-04-01T00:00:00.000Z',
    }]
    const view = await app.inject(`/api/admin/salary/${emp}?month=4&year=2026`)
    const res = await app.inject({
      method: 'POST', url: `/api/admin/salary/${emp}`,
      payload: {
        ...period, extra_work_amount: 0, other_deductions: 0, paid_amount: 0,
        expected_payroll_preview_fingerprint: view.json().salary.payrollPreviewFingerprint,
      },
    })
    expect(res.statusCode).toBe(409)
    expect(writes).toEqual([])
  })

  it('detects attendance changes after payroll preview', async () => {
    const view = await app.inject(`/api/admin/salary/${emp}?month=4&year=2026`)
    const fingerprint = view.json().salary.payrollPreviewFingerprint as string
    rows.attendance_records[0] = {
      ...rows.attendance_records[0],
      updated_at: '2026-04-03T00:00:00.000Z',
    }
    const res = await app.inject({
      method: 'POST', url: `/api/admin/salary/${emp}`,
      payload: {
        ...period, extra_work_amount: 0, other_deductions: 0, paid_amount: 0,
        expected_payroll_preview_fingerprint: fingerprint,
      },
    })
    expect(res.statusCode).toBe(409)
    expect(res.json().reason).toBe('preview')
    expect(writes).toEqual([])
  })

  it('detects a stale save from expected_saved_at', async () => {
    rows.monthly_salary = [{
      employee_id: emp, company_id: company, month: 4, year: 2026,
      is_finalized: false, updated_at: '2026-04-02T00:00:00.000Z', paid_amount: 0,
      extra_work_amount: 0, other_deductions: 0,
    }]
    const res = await app.inject({
      method: 'POST', url: `/api/admin/salary/${emp}`,
      payload: {
        ...period, extra_work_amount: 0, other_deductions: 0, paid_amount: 100,
        expected_saved_at: '2026-04-01T00:00:00.000Z',
        expected_payroll_preview_fingerprint: 'preview',
      },
    })
    expect(res.statusCode).toBe(409)
    expect(res.json().reason).toBe('stale')
  })

  it('finalizes with a fresh upsert', async () => {
    const res = await app.inject({
      method: 'POST', url: `/api/admin/salary/${emp}/finalize`,
      payload: {
        ...period, extra_work_amount: 0, other_deductions: 0, paid_amount: 500,
        expected_payroll_preview_fingerprint: (await app.inject(`/api/admin/salary/${emp}?month=4&year=2026`)).json().salary.payrollPreviewFingerprint,
      },
    })
    expect(res.statusCode).toBe(200)
    expect(res.json().salary.isFinalized).toBe(true)
    expect(writes.some(w => w.table === 'monthly_salary' && w.row.is_finalized === true)).toBe(true)
  })

  it('requires an expected revision before reopening payroll', async () => {
    rows.monthly_salary = [{
      employee_id: emp, company_id: company, month: 4, year: 2026,
      is_finalized: true, updated_at: '2026-04-01T00:00:00.000Z', payable_amount: 900,
    }]
    const missing = await app.inject({
      method: 'POST', url: `/api/admin/salary/${emp}/unfinalize`,
      payload: { ...period, reason: 'correction' },
    })
    expect(missing.statusCode).toBe(400)
    expect(missing.json().error).toMatch(/revision is required/i)
    const stale = await app.inject({
      method: 'POST', url: `/api/admin/salary/${emp}/unfinalize`,
      payload: { ...period, reason: 'correction', expected_updated_at: '2026-03-01T00:00:00.000Z' },
    })
    expect(stale.statusCode).toBe(409)
    const opened = await app.inject({
      method: 'POST', url: `/api/admin/salary/${emp}/unfinalize`,
      payload: { ...period, reason: 'correction', expected_updated_at: '2026-04-01T00:00:00.000Z' },
    })
    expect(opened.statusCode).toBe(200)
    expect(rows.monthly_salary[0].payable_amount).toBe(900)
    expect(rows.monthly_salary[0].is_finalized).toBe(false)
  })

  it('blocks advance insert on a finalized month', async () => {
    rows.monthly_salary = [{
      employee_id: emp, company_id: company, month: 4, year: 2026, is_finalized: true,
    }]
    const res = await app.inject({
      method: 'POST', url: '/api/admin/advances',
      payload: {
        employee_id: emp,
        amount: 100,
        deduct_month: 4,
        deduct_year: 2026,
        operation_key: '11111111-1111-4111-8111-111111111111',
      },
    })
    expect(res.statusCode).toBe(409)
  })
})