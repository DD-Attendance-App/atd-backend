import { describe, expect, it, vi } from 'vitest'
import { getDb } from '../db/supabase.js'
import { computeEmployeeSalary } from './salary.js'

vi.mock('../db/supabase.js', () => ({ getDb: vi.fn() }))

const period = { employeeId: 'one', month: 4, year: 2026 }
const saved = { extra_work_amount: 150, other_deductions: 50, paid_amount: 500 }

function mockReads(readSaved: () => Promise<unknown>) {
  const rows: Record<string, unknown> = {
    employees: { id: 'one', company_id: 'company', emp_code: 'E1', name: 'Fixture', monthly_salary: 26000 },
    companies: [{ salary_working_days: 26 }],
    attendance_records: [{ status: 'A' }, { status: 'OT' }],
    advance_payments: [{ amount: 200 }],
    attendance_settings: [
      { company_id: 'company', code: 'A', calc_type: 'absent' },
      { company_id: 'company', code: 'OT', calc_type: 'ot_fixed', fixed_amount: 300 },
    ],
    employee_type_overrides: [{ type_code: 'OT', override_amount: 400 }],
    monthly_salary: null,
  }
  vi.mocked(getDb).mockReturnValue({
    from(table: string) {
      let mode: 'single' | 'maybe' | 'saved' | 'list' = 'list'
      const query = {
        select: () => query,
        eq: () => query,
        single: () => { mode = 'single'; return query },
        maybeSingle: () => {
          mode = table === 'monthly_salary' ? 'saved' : 'maybe'
          return query
        },
        then(resolve: (v: unknown) => void, reject?: (err: unknown) => void) {
          if (mode === 'saved') return readSaved().then(resolve, reject)
          const raw = rows[table]
          if (mode === 'single') return Promise.resolve({ data: raw, error: null }).then(resolve)
          if (mode === 'maybe') {
            const data = Array.isArray(raw) ? raw[0] ?? null : raw
            return Promise.resolve({ data, error: null }).then(resolve)
          }
          return Promise.resolve({ data: raw, error: null }).then(resolve)
        },
      }
      return query
    },
  } as unknown as ReturnType<typeof getDb>)
}

describe('saved monthly salary reads', () => {
  it.each(['returned', 'rejected'])('fails safely on a %s database error', async mode => {
    mockReads(async () => {
      const error = new Error('private database detail')
      if (mode === 'rejected') throw error
      return { data: null, error }
    })
    await expect(computeEmployeeSalary(period)).rejects.toThrow(/^Unable to load salary data\. Please retry\.$/)
  })

  it.each([
    ['absent row', null],
    ['zero amounts', { extra_work_amount: 0, other_deductions: 0, paid_amount: 0 }],
  ] as const)('accepts %s', async (_, data) => {
    mockReads(async () => ({ data, error: null }))
    expect(await computeEmployeeSalary(period)).toMatchObject({
      additionalWork: 0, otherDeductions: 0, paidAmount: 0, balanceAmount: 25200,
    })
  })

  it('keeps the daily rate, OT override, advance and saved amounts', async () => {
    mockReads(async () => ({ data: saved, error: null }))
    expect(await computeEmployeeSalary(period)).toMatchObject({
      perDay: 1000, otAmount: 400, advanceTotal: 200, additionalWork: 150,
      otherDeductions: 50, paidAmount: 500, payableAmount: 25300, balanceAmount: 24800,
    })
  })

  it('returns stored totals for a finalized month', async () => {
    mockReads(async () => ({
      data: {
        is_finalized: true,
        updated_at: '2026-04-02T00:00:00.000Z',
        total_working_days: 30,
        base_salary: 26000,
        per_day_rate: 1000,
        present_days: 20,
        absent_days: 2,
        half_days: 0,
        extra_days: 0,
        absent_deduction: 2000,
        halfday_deduction: 0,
        ot_amount: 0,
        gross_earning: 24000,
        extra_work_amount: 0,
        advance_total: 100,
        other_deductions: 0,
        payable_amount: 23900,
        paid_amount: 20000,
        balance_amount: 3900,
      },
      error: null,
    }))
    const r = await computeEmployeeSalary(period)
    expect(r).toMatchObject({
      isFinalized: true,
      totalWorkingDays: 30,
      perDay: 1000,
      payableAmount: 23900,
      paidAmount: 20000,
      balanceAmount: 3900,
      savedAt: '2026-04-02T00:00:00.000Z',
    })
  })

  it('prefers explicit adjustments, including zero', async () => {
    mockReads(async () => ({ data: saved, error: null }))
    expect(await computeEmployeeSalary({
      ...period, additionalWork: 0, otherDeductions: 20, paidAmount: 0,
    })).toMatchObject({ additionalWork: 0, otherDeductions: 20, paidAmount: 0, balanceAmount: 25180 })
  })
})
