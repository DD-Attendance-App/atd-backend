import { getDb } from '../db/supabase.js'
import { loadCompanyAttendancePolicy } from './attendance-calendar.js'
import { isDateWithinEmployment } from '../lib/employee-eligibility.js'
import { createNotificationsForAdmins } from './notifications.js'

export type SelfMarkResult =
  | { ok: true; mode: 'request'; request: unknown }
  | { ok: true; mode: 'direct'; record: unknown }
  | { ok: false; status: number; error: string }

export async function employeeSelfMark(input: {
  employeeId: string
  companyId: string
  warehouseId: string | null
  date: string
  status?: string
  reason?: string | null
}): Promise<SelfMarkResult> {
  const policy = await loadCompanyAttendancePolicy(input.companyId)
  if (!policy.self_attendance_enabled) {
    return { ok: false, status: 403, error: 'Self-attendance is disabled for this company.' }
  }

  const status = (input.status ?? 'P').trim().toUpperCase() || 'P'
  const db = getDb()

  const { data: empRow } = await db.from('employees')
    .select('joining_date, exit_date, last_working_day, is_active')
    .eq('id', input.employeeId)
    .eq('company_id', input.companyId)
    .maybeSingle()
  if (!empRow?.is_active || !isDateWithinEmployment(input.date, empRow)) {
    return { ok: false, status: 403, error: 'Self-attendance is not available outside your employment period.' }
  }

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

  const { data: existing } = await db
    .from('attendance_records')
    .select('id, status')
    .eq('employee_id', input.employeeId)
    .eq('date', input.date)
    .maybeSingle()
  if (existing) {
    return { ok: false, status: 409, error: 'Attendance already marked for this date. Use a correction request.' }
  }

  const month = Number(input.date.slice(5, 7))
  const year = Number(input.date.slice(0, 4))
  const { data: finalized } = await db
    .from('monthly_salary')
    .select('id')
    .eq('employee_id', input.employeeId)
    .eq('month', month)
    .eq('year', year)
    .eq('is_finalized', true)
    .maybeSingle()
  if (finalized) {
    return { ok: false, status: 409, error: 'This month is finalized. Contact your administrator.' }
  }

  if (policy.self_attendance_require_approval) {
    const { data: request, error } = await db
      .from('attendance_requests')
      .insert({
        company_id: input.companyId,
        employee_id: input.employeeId,
        request_type: 'self_mark',
        date_from: input.date,
        date_to: null,
        requested_status: status,
        reason: input.reason ?? 'Self attendance',
        status: 'pending',
      })
      .select('*')
      .single()
    if (error) {
      if (/self_mark|request_type|check/i.test(error.message)) {
        return { ok: false, status: 503, error: 'Self-mark requests require the v10 migration.' }
      }
      return { ok: false, status: 400, error: error.message }
    }
    await createNotificationsForAdmins({
      companyId: input.companyId,
      type: 'self_mark_pending',
      title: 'Self-attendance pending',
      body: `An employee requested ${status} for ${input.date}.`,
      payload: { request_id: request.id, date: input.date, status },
    })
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
    p_date: input.date,
    p_changes: changes,
  })
  if (error) {
    return { ok: false, status: 409, error: error.message || 'Could not save attendance.' }
  }
  return { ok: true, mode: 'direct', record: Array.isArray(data) ? data[0] : data }
}

export async function employeeCheckIn(input: {
  employeeId: string
  companyId: string
  warehouseId: string | null
  date: string
  alsoSelfMark?: boolean
}): Promise<{ ok: true; punch: unknown; self_mark?: SelfMarkResult } | { ok: false; status: number; error: string }> {
  const policy = await loadCompanyAttendancePolicy(input.companyId)
  if (!policy.check_in_enabled) {
    return { ok: false, status: 403, error: 'Check-in is disabled for this company.' }
  }

  const db = getDb()
  const now = new Date().toISOString()
  const { workDateForPunch, resolveEmployeeShift } = await import('./work-hours.js')
  const { loadWorkforcePolicy } = await import('./workforce-policy.js')
  const punched = await workDateForPunch(input.companyId, input.warehouseId, now)
  const workDate = punched.workDate
  const wf = await loadWorkforcePolicy(input.companyId, workDate)
  let shift_template_id: string | null = null
  if (wf.workforce_management_enabled && wf.shift_scheduling_enabled) {
    const shift = await resolveEmployeeShift(input.companyId, input.employeeId, workDate)
    shift_template_id = shift?.id ?? null
  }

  const { data: punch, error } = await db
    .from('attendance_check_ins')
    .upsert({
      company_id: input.companyId,
      employee_id: input.employeeId,
      work_date: workDate,
      check_in_at: now,
      check_out_at: null,
      status: 'open',
      shift_template_id,
      updated_at: now,
    }, { onConflict: 'employee_id,work_date' })
    .select('*')
    .single()

  if (error) {
    if (/does not exist|schema cache/i.test(error.message)) {
      return { ok: false, status: 503, error: 'Check-in requires the v10 migration.' }
    }
    return { ok: false, status: 400, error: error.message }
  }

  let self_mark: SelfMarkResult | undefined
  if (input.alsoSelfMark !== false && policy.self_attendance_enabled) {
    self_mark = await employeeSelfMark({
      employeeId: input.employeeId,
      companyId: input.companyId,
      warehouseId: input.warehouseId,
      date: workDate,
      status: 'P',
      reason: 'Check-in',
    })
  }

  return { ok: true, punch, self_mark }
}

export async function employeeCheckOut(input: {
  employeeId: string
  companyId: string
  warehouseId?: string | null
  date: string
}): Promise<{ ok: true; punch: unknown } | { ok: false; status: number; error: string }> {
  const policy = await loadCompanyAttendancePolicy(input.companyId)
  if (!policy.check_in_enabled) {
    return { ok: false, status: 403, error: 'Check-out is disabled for this company.' }
  }

  const db = getDb()
  const now = new Date().toISOString()
  const { data: existing } = await db
    .from('attendance_check_ins')
    .select('*')
    .eq('employee_id', input.employeeId)
    .eq('work_date', input.date)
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
    .select('*')
    .single()

  if (error) return { ok: false, status: 400, error: error.message }

  const { finalizeCheckOutMetrics } = await import('./work-hours.js')
  if (punch?.id && punch.check_in_at && punch.check_out_at) {
    await finalizeCheckOutMetrics({
      companyId: input.companyId,
      employeeId: input.employeeId,
      warehouseId: input.warehouseId ?? null,
      workDate: (punch.work_date as string) ?? input.date,
      punchId: punch.id as string,
      checkInAt: punch.check_in_at as string,
      checkOutAt: punch.check_out_at as string,
    })
    const { data: refreshed } = await db
      .from('attendance_check_ins')
      .select('*')
      .eq('id', punch.id)
      .maybeSingle()
    if (refreshed) return { ok: true, punch: refreshed }
  }

  return { ok: true, punch }
}
