import { beforeEach, describe, expect, it, vi } from 'vitest'
import { autoMarkCalendarDay } from './auto-attendance.js'

const db = vi.hoisted(() => ({ from: vi.fn(), rpc: vi.fn() }))

vi.mock('../db/supabase.js', () => ({ getDb: () => db }))

const companyA = '00000000-0000-4000-8000-000000000001'
const companyB = '00000000-0000-4000-8000-000000000002'
const site = '00000000-0000-4000-8000-000000000010'
const date = '2026-12-27'

const policy = {
  self_attendance_enabled: false,
  self_attendance_require_approval: true,
  check_in_enabled: false,
  auto_mark_weekly_offs: true,
  auto_mark_holidays: true,
  attendance_reminder_enabled: false,
  attendance_reminder_hour: 18,
  missing_lookback_days: 7,
  auto_mark_lookback_days: 7,
  salary_working_days: 26,
  timezone: 'Asia/Kolkata',
  holiday_region_code: null,
}

type Row = Record<string, unknown>
let tables: Record<string, Row[]>
let companyId: string

function chain(table: string) {
  const query = {
    select: () => query,
    eq: () => query,
    in: () => query,
    lte: () => query,
    maybeSingle: () => ({ data: (tables[table] ?? [])[0] ?? null, error: null }),
    then: (fn: (v: { data: Row[]; error: null }) => void) => fn({ data: tables[table] ?? [], error: null }),
  }
  return query
}

beforeEach(() => {
  companyId = companyA
  tables = {
    companies: [{ id: companyA, ...policy }],
    company_holidays: [],
    warehouse_weekly_offs: [{ weekday: 0, warehouse_id: site, is_active: true }],
    employees: [
      { id: 'e1', company_id: companyA, warehouse_id: site, joining_date: '2025-01-01', is_active: true },
      { id: 'e2', company_id: companyA, warehouse_id: site, joining_date: '2025-01-01', is_active: true },
      { id: 'e3', company_id: companyA, warehouse_id: site, joining_date: '2025-01-01', is_active: true },
    ],
    attendance_records: [
      { employee_id: 'e1', company_id: companyA, date },
      { employee_id: 'e2', company_id: companyA, date },
      { employee_id: 'e3', company_id: companyA, date },
    ],
    attendance_requests: [],
    monthly_salary: [],
    attendance_settings: [{ code: 'P', calc_type: 'present', is_active: true }],
  }
  db.from.mockImplementation((table: string) => chain(table))
  db.rpc.mockResolvedValue({ data: [], error: null })
})

describe('autoMarkCalendarDay', () => {
  it('succeeds as noop when calendar is weekly off but all employees are already marked (no WO code)', async () => {
    const result = await autoMarkCalendarDay({ companyId, warehouseId: site, date })
    expect(result.outcome).toBe('noop')
    expect(result.error).toBeUndefined()
    expect(result.calendar_intent).toBe('WO')
    expect(result.skipped_existing).toBe(3)
    expect(db.rpc).not.toHaveBeenCalledWith('save_attendance_day_v1', expect.anything())
  })

  it('fails with AUTO_MARK_MISSING_CODE when blanks exist and WO is not configured', async () => {
    tables.attendance_records = []
    tables.attendance_settings = [{ code: 'P', calc_type: 'present', is_active: true }]
    const result = await autoMarkCalendarDay({ companyId, warehouseId: site, date })
    expect(result.outcome).toBe('failed')
    expect(result.failure_code).toBe('AUTO_MARK_MISSING_CODE')
    expect(result.eligible).toBe(3)
    expect(db.rpc).not.toHaveBeenCalled()
  })

  it('marks when WO is configured and employees are blank', async () => {
    tables.attendance_records = []
    tables.attendance_settings = [
      { code: 'P', calc_type: 'present', is_active: true },
      { code: 'WO', calc_type: 'no_effect', is_active: true },
    ]
    db.rpc.mockResolvedValue({
      data: [
        { employee_id: 'e1', status: 'WO', revision: 'r1' },
        { employee_id: 'e2', status: 'WO', revision: 'r2' },
        { employee_id: 'e3', status: 'WO', revision: 'r3' },
      ],
      error: null,
    })
    const result = await autoMarkCalendarDay({ companyId, warehouseId: site, date })
    expect(result.outcome).toBe('marked')
    expect(result.marked).toBe(3)
    expect(db.rpc).toHaveBeenCalledWith('save_attendance_day_v1', expect.anything())
  })

  it('does not leak company B policy into company A', async () => {
    tables.companies = [{ id: companyB, ...policy, auto_mark_weekly_offs: false }]
    companyId = companyB
    tables.employees = tables.employees.map(e => ({ ...e, company_id: companyB }))
    tables.attendance_records = []
    const result = await autoMarkCalendarDay({ companyId: companyB, warehouseId: site, date })
    expect(result.outcome).toBe('skipped_policy')
    expect(result.calendar_intent).toBeNull()
  })
})