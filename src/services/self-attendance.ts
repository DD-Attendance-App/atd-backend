import { getDb } from '../db/supabase.js'
import { classifyDay, readAttendancePolicy } from './attendance-calendar.js'
import { companyLocalClock } from '../lib/company-local-time.js'
import { resolveWorkTimeZone } from '../lib/workforce-local-time.js'
import { isDateWithinEmployment } from '../lib/employee-eligibility.js'
import { createNotificationsForAdmins } from './notifications.js'

export type SelfMarkResult =
  | { ok: true; mode: 'request'; request: unknown }
  | { ok: true; mode: 'direct'; record: unknown }
  | { ok: false; status: number; error: string }

type EmployeeScope = { employeeId: string; companyId: string; warehouseId: string | null }

export async function employeeAttendanceState(input: EmployeeScope) {
  const { companyId, employeeId, warehouseId } = input
  const db = getDb()
  const [policy, timezone] = await Promise.all([readAttendancePolicy(companyId), resolveWorkTimeZone(companyId, warehouseId)])
  if (!policy) throw new Error('Policy unavailable')
  const today = companyLocalClock(timezone).date
  const scoped = { company_id: companyId, employee_id: employeeId }
  const [day_kind, punch, mark, requests, payroll] = await Promise.all([
    classifyDay(companyId, warehouseId, today, policy),
    db.from('attendance_check_ins').select('check_in_at, check_out_at').match(scoped).eq('work_date', today).maybeSingle(),
    db.from('attendance_records').select('status').match(scoped).eq('date', today).maybeSingle(),
    db.from('attendance_requests').select('request_type, status, date_to').match(scoped)
      .lte('date_from', today).or(`date_to.gte.${today},and(date_to.is.null,date_from.eq.${today})`)
      .in('status', ['approved', 'pending', 'rejected']).order('created_at', { ascending: false }),
    db.from('monthly_salary').select('id').match(scoped).eq('month', Number(today.slice(5, 7)))
      .eq('year', Number(today.slice(0, 4))).eq('is_finalized', true).maybeSingle(),
  ])
  if (punch.error || mark.error || requests.error || !requests.data || payroll.error) throw new Error('Attendance unavailable')
  const review = requests.data.find(row => row.request_type === 'self_mark')
  return {
    policy, today, day_kind, punch: punch.data, today_status: mark.data?.status ?? null,
    review_status: review?.status ?? null,
    protected: !!payroll.data || requests.data.some(row => row.status === 'approved'),
    pending: requests.data.some(row => row.status === 'pending' && row.request_type === 'self_mark'),
  }
}

type State = Awaited<ReturnType<typeof employeeAttendanceState>>

async function validateEntry(input: EmployeeScope, state: State) {
  if (!state.policy.self_attendance_enabled) return 'Self-attendance is disabled for this company.'
  if (state.day_kind.kind !== 'working') return 'Attendance is not required on this day.'
  if (state.protected || state.today_status || state.pending) return 'Attendance is already recorded, pending or protected.'
  const { data, error } = await getDb().from('employees')
    .select('joining_date, exit_date, last_working_day, is_active, warehouse_id')
    .eq('id', input.employeeId).eq('company_id', input.companyId).maybeSingle()
  if (error || !data?.is_active || data.warehouse_id !== input.warehouseId || !isDateWithinEmployment(state.today, data)) {
    return 'Attendance is unavailable for this employment period or site.'
  }
  return null
}

export async function employeeSelfMark(input: EmployeeScope & { date?: string; reason?: string | null },
  checkedIn?: State): Promise<SelfMarkResult> {
  const state = checkedIn ?? await employeeAttendanceState(input)
  const { policy, today: date } = state
  if (!checkedIn) {
    if (!policy.self_attendance_enabled) return { ok: false, status: 403, error: 'Self-attendance is disabled.' }
    if (input.date && input.date !== date) return { ok: false, status: 400, error: 'Use today’s date.' }
    if (policy.check_in_enabled) return { ok: false, status: 403, error: 'Use Check in to record attendance.' }
    const blocked = await validateEntry(input, state)
    if (blocked) return { ok: false, status: 409, error: blocked }
  }
  const status = 'P'
  const db = getDb()
  const { data: setting } = await db
    .from('attendance_settings')
    .select('code')
    .eq('company_id', input.companyId)
    .eq('code', status)
    .eq('is_active', true)
    .maybeSingle()
  if (!setting) {
    return { ok: false, status: 400, error: 'Attendance code is not available.' }
  }

  if (policy.self_attendance_require_approval) {
    const { data: request, error } = await db
      .from('attendance_requests')
      .insert({
        company_id: input.companyId,
        employee_id: input.employeeId,
        request_type: 'self_mark',
        date_from: date,
        date_to: null,
        requested_status: status,
        reason: input.reason ?? 'Self attendance',
        status: 'pending',
      })
      .select('*')
      .single()
    if (error) {
      if (error.code === '23505') return { ok: false, status: 409, error: 'Attendance is already pending.' }
      if (/self_mark|request_type|check/i.test(error.message)) {
        return { ok: false, status: 503, error: 'Self-mark requests require the v10 migration.' }
      }
      return { ok: false, status: 503, error: 'Could not submit attendance. Check your requests.' }
    }
    if (!request?.id) return { ok: false, status: 503, error: 'Check your requests before retrying.' }
    await createNotificationsForAdmins({
      companyId: input.companyId,
      warehouseId: input.warehouseId,
      type: 'self_mark_pending',
      title: 'Self-attendance pending',
      body: `An employee requested ${status} for ${date}.`,
      payload: { request_id: request.id, date, status },
    }).catch(() => 0)
    return { ok: true, mode: 'request', request }
  }

  const changes = [{
    op: 'set' as const,
    employee_id: input.employeeId,
    warehouse_id: input.warehouseId,
    status,
    expected: null,
  }]
  const warehouses = input.warehouseId ? [input.warehouseId] : null
  const { data, error } = await db.rpc('save_attendance_day_v1', {
    p_company: input.companyId,
    p_warehouses: warehouses,
    p_date: date,
    p_changes: changes,
  })
  const record = Array.isArray(data) && data.length === 1 ? data[0] : null
  if (error || record?.employee_id !== input.employeeId || record.status !== status || !record.revision) {
    return { ok: false, status: 409, error: 'Check your attendance before retrying.' }
  }
  return { ok: true, mode: 'direct', record }
}

export async function employeeCheckIn(input: EmployeeScope & { date?: string }): Promise<
  { ok: true; punch: unknown; self_mark: SelfMarkResult } | { ok: false; status: number; error: string }
> {
  const state = await employeeAttendanceState(input)
  if (!state.policy.check_in_enabled) return { ok: false, status: 403, error: 'Check-in is disabled.' }
  if (state.punch || (input.date && input.date !== state.today)) return { ok: false, status: 409, error: 'Check your current attendance.' }
  const blocked = await validateEntry(input, state)
  if (blocked) return { ok: false, status: 409, error: blocked }
  const db = getDb()
  const now = new Date().toISOString()
  const workDate = state.today
  const { resolveEmployeeShift } = await import('./work-hours.js')
  const { loadWorkforcePolicy } = await import('./workforce-policy.js')
  const wf = await loadWorkforcePolicy(input.companyId, workDate)
  let shift_template_id: string | null = null
  if (wf.workforce_management_enabled && wf.shift_scheduling_enabled) {
    const shift = await resolveEmployeeShift(input.companyId, input.employeeId, workDate)
    shift_template_id = shift?.id ?? null
  }

  const { data: punch, error } = await db
    .from('attendance_check_ins')
    .insert({
      company_id: input.companyId,
      employee_id: input.employeeId,
      work_date: workDate,
      check_in_at: now,
      check_out_at: null,
      status: 'open',
      shift_template_id,
      updated_at: now,
    })
    .select('*')
    .single()

  if (error) {
    if (/does not exist|schema cache/i.test(error.message)) {
      return { ok: false, status: 503, error: 'Check-in requires the v10 migration.' }
    }
    return { ok: false, status: error.code === '23505' ? 409 : 503, error: 'Check your current punch before retrying.' }
  }

  if (!punch?.id) return { ok: false, status: 503, error: 'Check your current punch before retrying.' }
  const self_mark = await employeeSelfMark({ ...input, reason: 'Check-in' }, state)
    .catch((): SelfMarkResult => ({ ok: false, status: 503, error: 'Check-in recorded. Attendance needs review.' }))
  return { ok: true, punch, self_mark }
}

export async function employeeCheckOut(input: EmployeeScope & { date?: string }): Promise<
  { ok: true; punch: unknown } | { ok: false; status: number; error: string }
> {
  const state = await employeeAttendanceState(input)
  if (!state.policy.check_in_enabled || !state.policy.self_attendance_enabled || (input.date && input.date !== state.today)) {
    return { ok: false, status: 403, error: 'Check-out is unavailable.' }
  }
  const db = getDb()
  const now = new Date().toISOString()
  const { data: existing } = await db
    .from('attendance_check_ins')
    .select('*')
    .eq('employee_id', input.employeeId)
    .eq('company_id', input.companyId)
    .eq('work_date', state.today)
    .maybeSingle()

  if (!existing?.check_in_at) {
    return { ok: false, status: 400, error: 'Check in before checking out.' }
  }
  if (existing.check_out_at) {
    return { ok: false, status: 409, error: 'Already checked out for today.' }
  }

  const { data: punch, error } = await db
    .from('attendance_check_ins')
    .update({ check_out_at: now, status: 'complete', updated_at: now })
    .eq('id', existing.id)
    .eq('company_id', input.companyId)
    .eq('employee_id', input.employeeId)
    .is('check_out_at', null)
    .eq('status', 'open')
    .select('*')
    .single()

  if (error || !punch?.check_out_at) return { ok: false, status: 409, error: 'Check your current punch before retrying.' }

  const { finalizeCheckOutMetrics } = await import('./work-hours.js')
  if (punch?.id && punch.check_in_at && punch.check_out_at) {
    await finalizeCheckOutMetrics({
      companyId: input.companyId,
      employeeId: input.employeeId,
      warehouseId: input.warehouseId ?? null,
      workDate: (punch.work_date as string) ?? state.today,
      punchId: punch.id as string,
      checkInAt: punch.check_in_at as string,
      checkOutAt: punch.check_out_at as string,
    })
    const { data: refreshed } = await db
      .from('attendance_check_ins')
      .select('*')
      .eq('id', punch.id)
      .eq('company_id', input.companyId)
      .eq('employee_id', input.employeeId)
      .maybeSingle()
    if (refreshed) return { ok: true, punch: refreshed }
  }

  return { ok: true, punch }
}
