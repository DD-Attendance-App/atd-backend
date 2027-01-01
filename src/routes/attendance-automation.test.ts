import Fastify from 'fastify'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { attendanceAutomationRoutes } from './attendance-automation.js'
import { loadCalendarRange, resolveWeeklyOffWeekdays } from '../services/attendance-calendar.js'
import { autoMarkCalendarDay } from '../services/auto-attendance.js'

const db = vi.hoisted(() => ({ from: vi.fn(), rpc: vi.fn() }))
const audit = vi.hoisted(() => vi.fn(async () => {}))
vi.mock('../db/supabase.js', () => ({ getDb: () => db }))
vi.mock('../lib/company-scope.js', () => ({ requireCompanyId: async () => ({ ok: true, companyId: 'company' }) }))
vi.mock('../services/audit-log.js', () => ({ adminActor: () => ({}), writeAuditLog: audit }))
vi.mock('../services/notifications.js', () => ({ registerPushDevice: vi.fn(), createNotificationsForAdmins: vi.fn(), notifyEmployee: vi.fn() }))
vi.mock('../services/self-attendance.js', () => ({ employeeCheckIn: vi.fn(), employeeCheckOut: vi.fn(), employeeSelfMark: vi.fn() }))

const app = Fastify()
const site = '10000000-0000-4000-8000-000000000001'
app.decorate('authenticateAdmin', async req => {
  req.admin = {
    id: 'admin', role: 'admin', company_id: 'company', company_ids: ['company'], company_role: 'admin',
    warehouse_ids: [site], is_super_admin: false, permissions: ['settings:edit', 'settings:view', 'attendance:edit'],
  }
})
app.decorate('authenticateEmployee', async req => {
  req.employee = { id: 'employee', company_id: 'company', warehouse_id: site, emp_code: 'E' }
})
app.decorate('requirePermission', () => async () => {})
app.register(attendanceAutomationRoutes)
afterAll(() => app.close())
const base = '/api/admin/attendance/'
const holiday = { holiday_date: '2027-01-01', name: 'New year', kind: 'custom', is_active: true, region_code: null }
const row = { ...holiday, id: 'id', company_id: 'company', warehouse_id: null }
const policy = { self_attendance_enabled: false, self_attendance_require_approval: true, timezone: 'Asia/Kolkata' }
const write = vi.fn()
let data: Record<string, unknown>
let failure: string
let conflict: boolean
let failHolidayInsert: boolean

beforeEach(() => {
  vi.clearAllMocks()
  data = { companies: policy, company_holidays: row, warehouse_weekly_offs: [], warehouses: { id: site } }
  failure = ''
  conflict = false
  failHolidayInsert = false
  db.from.mockImplementation((table: string) => {
    let writing = false
    const q = {
      range: () => q, select: () => q, eq: () => q, is: () => q, order: () => q, in: () => q, lte: () => q, gte: () => q, or: () => q,
      insert: (input: unknown) => { writing = true; write(table, input); return q },
      update: (input: unknown) => { writing = true; write(table, input); return q },
      delete: () => { writing = true; write(table, 'delete'); return q },
      maybeSingle: () => result(), single: () => result(),
      then: (resolve: (response: unknown) => void) => resolve(result()),
    }
    function result() {
      if (table === failure || (failHolidayInsert && writing && table === 'company_holidays')) {
        failHolidayInsert = false
        return { data: null, error: { code: '23505', message: 'uq_company_holidays_scope' } }
      }
      return { data: writing && conflict ? null : data[table], error: null }
    }
    return q
  })
  db.rpc.mockResolvedValue({ data: { changed: false, weekly_offs: [] }, error: null })
})

describe('Automation write contract', () => {
  it('rejects foreign employee identifiers and arbitrary attendance codes', async () => {
    for (const payload of [{ employee_id: 'other' }, { status: 'A' }, { warehouse_id: site }]) {
      const result = await app.inject({ method: 'POST', url: '/api/employee/attendance/self-mark', payload })
      expect(result.statusCode).toBe(400)
    }
    expect(write).not.toHaveBeenCalled()
  })

  it('maps a holiday uniqueness conflict to a safe 409 and does not audit it', async () => {
    failure = 'company_holidays'
    const res = await app.inject({ method: 'POST', url: base + 'holidays', payload: holiday })
    expect(res.statusCode).toBe(409)
    expect(res.json().error).toMatch(/holiday already exists/)
    expect(res.body).not.toContain('uq_company_holidays_scope')
    expect(audit).not.toHaveBeenCalled()
  })

  it('reactivates an inactive holiday instead of blocking a new insert', async () => {
    failHolidayInsert = true
    data.company_holidays = { ...row, is_active: false }
    const res = await app.inject({ method: 'POST', url: base + 'holidays', payload: holiday })
    expect(res.statusCode).toBe(200)
    expect(write).toHaveBeenCalledWith('company_holidays', expect.objectContaining({ is_active: true, name: 'New year' }))
    expect(audit).toHaveBeenCalled()
  })

  it('rejects an unassigned site and excludes unrelated site rows from reads', async () => {
    const other = '10000000-0000-4000-8000-000000000002'
    const res = await app.inject({ method: 'POST', url: base + 'holidays', payload: { ...holiday, warehouse_id: other } })
    expect(res.statusCode).toBe(403)
    expect(write).not.toHaveBeenCalled()
    data.company_holidays = [row, { ...row, warehouse_id: other }]
    const read = await app.inject({ method: 'GET', url: base + 'holidays?year=2027' })
    expect(read.json().holidays).toEqual([row])
  })

  it('returns only company and selected-site rows and distinguishes unavailable data from an empty year', async () => {
    const url = base + 'holidays?year=2027&warehouse_id=' + site
    const local = { ...row, id: 'local', warehouse_id: site }
    data.company_holidays = [row, local, { ...row, company_id: 'other' }, { ...row, warehouse_id: 'other' }]
    const response = await app.inject(url)
    expect(response.json().holidays).toEqual([row, local])
    expect(response.headers['cache-control']).toBe('private, no-store')
    data.company_holidays = []
    expect((await app.inject(url)).json().holidays).toEqual([])
    data.company_holidays = null
    expect((await app.inject(url)).statusCode).toBe(503)
    failure = 'company_holidays'
    expect((await app.inject(url)).statusCode).toBe(503)
  })

  it('returns every page of a capped calendar', async () => {
    const rows = [row, { ...row, id: 'two' }]
    const original = db.from.getMockImplementation()!
    db.from.mockImplementation((table: string) => {
      const query = original(table)
      if (table === 'company_holidays') query.range = (from: number) => ({
        data: rows.slice(from, from + 1), count: rows.length, error: null,
      })
      return query
    })
    const read = await app.inject(base + 'holidays?year=2027')
    expect(read.json().holidays).toEqual(rows)
  })

  it('rejects stale edits and removals and skips duplicate delete audits', async () => {
    for (const method of ['PATCH', 'DELETE'] as const) {
      const res = await app.inject({ method, url: base + 'holidays/id', payload: { expected: { ...holiday, name: 'Earlier' }, ...(method === 'PATCH' && { name: 'Updated' }) } })
      expect(res.statusCode).toBe(409)
    }
    data.company_holidays = null
    expect((await app.inject({ method: 'DELETE', url: base + 'holidays/id' })).statusCode).toBe(200)
    expect(write).not.toHaveBeenCalled()
    expect(audit).not.toHaveBeenCalled()
  })

  it('advertises paired policy writes and returns a string holiday validation error', async () => {
    const policy = await app.inject({ method: 'GET', url: base + 'policy' })
    expect(policy.json()).toMatchObject({ supports_expected_policy: true })
    const bad = await app.inject({ method: 'POST', url: base + 'holidays', payload: { holiday_date: 'nope', name: '' } })
    expect(bad.statusCode).toBe(400)
    expect(bad.json().error).toBe('Check the holiday date and name.')
  })

  it('filters policy no-ops and guards the compare-and-update race', async () => {
    const save = (payload: unknown) => app.inject({ method: 'PATCH', url: base + 'policy', payload: payload as object })
    expect((await save({ self_attendance_enabled: false })).statusCode).toBe(200)
    expect((await save({ self_attendance_enabled: true })).statusCode).toBe(400)
    expect((await save({ self_attendance_enabled: true, expected: { self_attendance_enabled: true } })).statusCode).toBe(409)
    expect(write).not.toHaveBeenCalled()
    conflict = true
    expect((await save({ self_attendance_enabled: true, expected: { self_attendance_enabled: false } })).statusCode).toBe(409)
    expect(audit).not.toHaveBeenCalled()
  })

  it('imports company-provided holiday rows and skips duplicates without seeding a default list', async () => {
    const template = await app.inject({ method: 'GET', url: base + 'holidays/template' })
    expect(template.statusCode).toBe(200)
    expect(template.body).toContain('holiday_date,name,kind,region_code,warehouse_id')
    db.rpc.mockResolvedValueOnce({
      data: { created: 1, skipped: [], holidays: [{ holiday_date: '2028-01-01', name: 'Founders Day' }] },
      error: null,
    })
    const imported = await app.inject({
      method: 'POST',
      url: base + 'holidays/import',
      payload: { holidays: [{ holiday_date: '2028-01-01', name: 'Founders Day', kind: 'custom' }] },
    })
    expect(imported.statusCode).toBe(200)
    expect(imported.json().created).toBe(1)
    expect(db.rpc).toHaveBeenCalledWith('import_company_holidays_v1', expect.objectContaining({ p_company_id: 'company' }))
    db.rpc.mockResolvedValueOnce({
      data: { created: 0, skipped: [{ holiday_date: '2028-01-01', name: 'Founders Day', reason: 'duplicate' }], holidays: [] },
      error: null,
    })
    const dup = await app.inject({
      method: 'POST',
      url: base + 'holidays/import',
      payload: { holidays: [{ holiday_date: '2028-01-01', name: 'Founders Day', kind: 'custom' }] },
    })
    expect(dup.statusCode).toBe(200)
    expect(dup.json().skipped[0].reason).toBe('duplicate')
  })

  it('uses one scoped atomic weekly-off call and audits only actual changes', async () => {
    const unsafe = await app.inject({ method: 'PUT', url: base + 'weekly-offs', payload: { weekdays: [] } })
    expect(unsafe.statusCode).toBe(400)
    expect(db.rpc).not.toHaveBeenCalled()
    const read = await app.inject(base + 'weekly-offs')
    expect(read.json()).toEqual({ weekly_offs: [], supports_expected_weekdays: true })
    expect(read.headers['cache-control']).toBe('private, no-store')
    const save = () => app.inject({ method: 'PUT', url: base + 'weekly-offs', payload: { weekdays: [2, 0, 2], expected_weekdays: [0] } })
    expect((await save()).statusCode).toBe(200)
    expect(db.rpc).toHaveBeenCalledWith('replace_weekly_offs_v1', { p_company: 'company', p_warehouse: null, p_weekdays: [0, 2], p_expected: [0] })
    expect(audit).not.toHaveBeenCalled()
    db.rpc.mockResolvedValueOnce({ data: { conflict: true }, error: null })
    expect((await save()).statusCode).toBe(409)
    db.rpc.mockResolvedValueOnce({ data: null, error: { code: 'PGRST202' } })
    expect((await save()).statusCode).toBe(503)
    expect(write).not.toHaveBeenCalled()
    db.rpc.mockResolvedValueOnce({ data: { changed: true, weekly_offs: [] }, error: null })
    expect((await save()).statusCode).toBe(200)
    expect(audit).toHaveBeenCalledTimes(1)
  })

  it('loads a range once and respects site overrides, region and explicit off-day removal', async () => {
    data.company_holidays = [{ ...row, warehouse_id: site }, { ...row, kind: 'state', region_code: 'other' }]
    data.warehouse_weekly_offs = [{ weekday: 0, warehouse_id: site, is_active: false }]
    const classify = await loadCalendarRange('company', ['2027-01-01', '2027-01-03'])
    expect(classify(site, '2027-01-01')).toBe('holiday')
    expect(classify(null, '2027-01-01')).toBe('working')
    expect(classify(site, '2027-01-03')).toBe('working')
    expect(classify(null, '2027-01-03')).toBe('weekly_off')
    expect(db.from).toHaveBeenCalledTimes(3)
    failure = 'company_holidays'
    await expect(loadCalendarRange('company', ['2027-01-01'])).rejects.toThrow('calendar')
  })

  it('distinguishes explicitly cleared weekly offs from the default Sunday', async () => {
    expect(await resolveWeeklyOffWeekdays('company', site)).toEqual([0])
    data.warehouse_weekly_offs = [{ weekday: 0, warehouse_id: null, is_active: false }]
    expect(await resolveWeeklyOffWeekdays('company', site)).toEqual([])
  })

  it('fails closed on incomplete protection reads before any automatic marks', async () => {
    data.company_holidays = []
    data.attendance_settings = [{ code: 'HD', calc_type: 'no_effect', is_active: true }]
    data.employees = [{ id: 'emp', warehouse_id: site, joining_date: '2025-01-01' }]
    data.attendance_records = []
    data.attendance_requests = []
    failure = 'monthly_salary'
    data.company_holidays = [row]
    const result = await autoMarkCalendarDay({ companyId: 'company', warehouseId: site, date: '2027-01-01', forceStatus: 'HD' })
    expect(result.outcome).toBe('failed')
    expect(result.error).toMatch(/finalized payroll/)
    expect(db.rpc).not.toHaveBeenCalled()
  })

  it('rejects forced marks that disagree with the configured calendar', async () => {
    data.company_holidays = []
    const result = await app.inject({ method: 'POST', url: base + 'auto-mark',
      payload: { warehouse_id: site, date: '2027-01-01', force_status: 'HD' } })
    expect(result.statusCode).toBe(409)
    expect(db.rpc).not.toHaveBeenCalled()
  })

  it('rejects a failed calendar action instead of reporting success', async () => {
    data.company_holidays = []
    data.attendance_settings = []
    data.company_holidays = [row]
    const res = await app.inject({ method: 'POST', url: base + 'auto-mark', payload: { warehouse_id: site, date: '2027-01-01' } })
    expect(res.statusCode).toBe(409)
    expect(res.json().error).toMatch(/could not be confirmed/)
    expect(db.rpc).not.toHaveBeenCalled()
  })

  it('does not run duplicate reminders when the job is already claimed', async () => {
    db.rpc.mockResolvedValueOnce({ data: null, error: null })
    const res = await app.inject({ method: 'POST', url: base + 'reminders/run', payload: {} })
    expect(res.statusCode).toBe(409)
    expect(db.rpc).toHaveBeenCalledTimes(1)
  })
})
