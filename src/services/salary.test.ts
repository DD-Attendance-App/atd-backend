import { describe, expect, it, vi } from 'vitest'
import { getDb } from '../db/supabase.js'
import { computeEmployeeSalary } from './salary.js'

vi.mock('../db/supabase.js', () => ({ getDb: vi.fn() }))

const period = { employeeId: 'one', month: 4, year: 2026 }
const saved = { extra_work_amount: 150, other_deductions: 50, paid_amount: 500 }

function mockReads(readSaved: () => Promise<unknown>) {
  const rows: Record<string, unknown> = {
    employees: { id: 'one', emp_code: 'E1', name: 'Fixture', monthly_salary: 26000 },
    attendance_records: [{ status: 'A' }, { status: 'OT' }],
    advance_payments: [{ amount: 200 }],
    attendance_settings: [
      { code: 'A', calc_type: 'absent' },
      { code: 'OT', calc_type: 'ot_fixed', fixed_amount: 300 },
    ],
    employee_type_overrides: [{ type_code: 'OT', override_amount: 400 }],
  }
  vi.mocked(getDb).mockReturnValue({
    from(table: string) {
      const query = {
        select: () => query,
        eq: () => query,
        single: () => query,
        maybeSingle: readSaved,
        data: rows[table],
        error: null,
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

  it('prefers explicit adjustments, including zero', async () => {
    mockReads(async () => ({ data: saved, error: null }))
    expect(await computeEmployeeSalary({
      ...period, additionalWork: 0, otherDeductions: 20, paidAmount: 0,
    })).toMatchObject({ additionalWork: 0, otherDeductions: 20, paidAmount: 0, balanceAmount: 25180 })
  })
})
