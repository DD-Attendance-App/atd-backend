import ExcelJS from 'exceljs'
import Fastify from 'fastify'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { getDb } from '../db/supabase.js'
import { calculateSalary } from '../lib/salary-calculator.js'
import { computeEmployeeSalary } from '../services/salary.js'
import { reportRoutes } from './reports.js'

vi.mock('../db/supabase.js', () => ({ getDb: vi.fn() }))
vi.mock('../services/salary.js', () => ({ computeEmployeeSalary: vi.fn() }))

const employees = [
  { id: 'one', emp_code: 'E1', name: 'First fixture', monthly_salary: 26000 },
  { id: 'two', emp_code: 'E2', name: 'Second fixture', monthly_salary: 52000 },
]
const settings = [{ code: 'P', label: 'Present', calc_type: 'present', fixed_amount: 0, multiplier: 1 }]
const attendanceRows = employees.map(e => ({ employee_id: e.id, date: '2026-04-01', status: 'P' }))
const rows: Record<string, unknown[]> = {
  employees,
  attendance_settings: settings,
  attendance_records: attendanceRows,
  employee_bank_details: [],
  advance_payments: [{ employee_id: 'one', amount: 125, date: '2026-04-02' }],
}
const salaries = employees.map((employee, index) => calculateSalary({
  employee, settings, includeDayAmounts: true, records: [{ status: 'P' }], month: 4, year: 2026,
  advanceTotal: index === 0 ? 125 : 0, paidAmount: index === 0 ? 0 : 52000,
}))
const calculate = vi.mocked(computeEmployeeSalary)
const readAttendancePage = vi.fn((from: number, to: number) => {
  return { data: attendanceRows.slice(from, to + 1), error: null, count: attendanceRows.length }
})
const app = Fastify()
app.decorate('authenticateAdmin', async (req) => {
  req.admin = {
    id: 'admin', role: 'admin', is_super_admin: false, permissions: ['reports:export'],
    warehouse_ids: ['site'], company_ids: ['company'], company_id: 'company', company_role: 'admin',
  }
})
app.decorate('requirePermission', () => async () => {})
app.register(reportRoutes)
afterAll(() => app.close())

beforeEach(() => {
  readAttendancePage.mockClear()
  calculate.mockReset().mockImplementation(async ({ employeeId }) =>
    salaries.find(s => s.employee.id === employeeId)!)
  vi.mocked(getDb).mockReturnValue({
    from(table: string) {
      const query = {
        select: () => query, eq: () => query, order: () => query,
        range: (from: number, to: number) => {
          if (table !== 'attendance_records') throw new Error('Unexpected paged table')
          return readAttendancePage(from, to)
        },
        maybeSingle: async () => ({ data: { code: 'S', name: 'Site' }, error: null }),
        data: rows[table], error: null,
      }
      return query
    },
  } as unknown as ReturnType<typeof getDb>)
})

function request(type: string) {
  return app.inject({ method: 'GET', url: `/api/admin/reports?month=4&year=2026&type=${type}` })
}

async function expectFailure(type: string) {
  const res = await request(type)
  expect(calculate.mock.calls.map(([p]) => p.employeeId)).toEqual(['one', 'two'])
  expect(res.statusCode).toBeGreaterThanOrEqual(500)
  expect(res.headers['content-disposition']).toBeUndefined()
  expect(res.headers['content-type']).toContain('application/json')
  expect(res.json()).toEqual({ error: 'Unable to prepare the report. Please retry.' })
}

async function workbook(type: string) {
  const res = await request(type)
  expect(res.statusCode).toBe(200)
  expect(res.headers['content-disposition']).toContain('attachment')
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(res.rawPayload as unknown as ExcelJS.Buffer)
  return wb
}

describe.each(['salary', 'attendance', 'full', 'amounts'])('%s export', type => {
  it('stops when the second calculation throws', async () => {
    calculate.mockResolvedValueOnce(salaries[0]).mockRejectedValueOnce(new Error('private database detail'))
    await expectFailure(type)
  })

  it('stops when the second calculation is missing', async () => {
    calculate.mockResolvedValueOnce(salaries[0]).mockResolvedValueOnce(undefined as never)
    await expectFailure(type)
  })
})

it('does not export or calculate payroll when a short attendance page is followed by a gap', async () => {
  readAttendancePage
    .mockReturnValueOnce({ data: attendanceRows.slice(0, 1), error: null, count: 2 })
    .mockReturnValueOnce({ data: [], error: null, count: 2 })
  const res = await request('full')
  expect(readAttendancePage.mock.calls.map(([from]) => from)).toEqual([0, 1])
  expect(res.statusCode).toBe(500)
  expect(res.headers['content-disposition']).toBeUndefined()
  expect(res.json()).toEqual({ error: 'Unable to prepare the report. Please retry.' })
  expect(calculate).not.toHaveBeenCalled()
})

it('keeps the warehouse guard ahead of salary calculations', async () => {
  const res = await app.inject('/api/admin/reports?month=4&year=2026&type=salary&warehouse_id=other')
  expect(res.statusCode).toBe(403)
  expect(calculate).not.toHaveBeenCalled()
  expect(res.headers['content-disposition']).toBeUndefined()
})

it('rejects missing financial fields without turning them into zeros', async () => {
  calculate.mockResolvedValueOnce(salaries[0]).mockResolvedValueOnce({ ...salaries[1], paidAmount: undefined as never })
  await expectFailure('full')
})

it('rejects a result for the wrong employee', async () => {
  calculate.mockResolvedValue(salaries[0])
  await expectFailure('salary')
})

it('does not derive a replacement daily rate for an incomplete calculation', async () => {
  calculate.mockResolvedValueOnce(salaries[0]).mockResolvedValueOnce({ ...salaries[1], perDay: undefined as never })
  await expectFailure('amounts')
})

it('stops when a daily amount is missing for the second employee', async () => {
  calculate.mockResolvedValueOnce(salaries[0]).mockResolvedValueOnce({ ...salaries[1], typeBreakdown: [] })
  await expectFailure('amounts')
})

it('preserves sheet order, calculated amounts and genuine zeros', async () => {
  const wb = await workbook('full')
  expect(wb.worksheets.map(s => s.name)).toEqual([
    'Attendance', 'Salary', 'Advances', 'Bank Details', 'Day Amounts', 'Attendance Types',
  ])
  const salary = wb.getWorksheet('Salary')!
  expect(salary.getCell('R5').value).toBe(25875)
  expect(salary.getCell('S5').value).toBe(0)
  expect(salary.getCell('T6').value).toBe(0)
  expect(wb.getWorksheet('Attendance')!.getCell('F5').value).toBe('P')
  expect(wb.getWorksheet('Attendance')!.getRow(5).getCell(44).value).toBe(25875)
  expect(wb.getWorksheet('Day Amounts')!.getCell('E6').value).toBe(2000)
})

it('uses the supplied daily rate even when it is zero', async () => {
  calculate.mockResolvedValueOnce(calculateSalary({
    employee: { ...employees[0], monthly_salary: 0 }, settings, includeDayAmounts: true, records: [{ status: 'P' }],
  }))
  const ws = (await workbook('amounts')).getWorksheet('Day Amounts')!
  expect(ws.getCell('D5').value).toBe(0)
  expect(ws.getCell('E5').value).toBe(0)
  expect(ws.getCell('E6').value).toBe(2000)
})

it.each([
  ['advances', 'Advances', 'E5', 125],
  ['bank', 'Bank Details', 'I5', 26000],
  ['settings', 'Attendance Types', 'A5', 'P'],
] as const)('%s export needs no salary calculation', async (type, sheet, cell, value) => {
  calculate.mockRejectedValue(new Error('unavailable'))
  const wb = await workbook(type)
  expect(calculate).not.toHaveBeenCalled()
  expect(wb.getWorksheet(sheet)!.getCell(cell).value).toBe(value)
})
