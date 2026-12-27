import { getDb } from '../db/supabase.js'
import {
  instantToLocalDate,
  nextLocalDateInZone,
  resolveWorkTimeZone,
  timeToMinutes,
  zonedWallClockToUtc,
} from '../lib/workforce-local-time.js'
import { loadWorkforcePolicy } from './workforce-policy.js'

export type ShiftSnapshot = {
  id: string
  name: string
  start_local: string
  end_local: string
  crosses_midnight: boolean
  paid_break_minutes: number
  unpaid_break_minutes: number
  late_grace_minutes: number | null
  early_grace_minutes: number | null
  expected_work_minutes: number
}

type PunchMetrics = {
  work_minutes: number
  late_minutes: number
  early_leave_minutes: number
  overtime_minutes: number
  missing_checkout: boolean
}

export function shiftWindowBounds(workDate: string, shift: ShiftSnapshot, timeZone: string): { startMs: number; endMs: number } {
  const startMs = zonedWallClockToUtc(workDate, shift.start_local, timeZone)
  let endDate = workDate
  const startM = timeToMinutes(shift.start_local)
  const endM = timeToMinutes(shift.end_local)
  if (shift.crosses_midnight || endM <= startM) {
    endDate = nextLocalDateInZone(workDate, timeZone)
  }
  const endMs = zonedWallClockToUtc(endDate, shift.end_local, timeZone)
  return { startMs, endMs }
}

export function computePunchMetrics(input: {
  workDate: string
  checkInAt: string
  checkOutAt: string | null
  shift: ShiftSnapshot | null
  timeZone: string
  lateGrace: number
  earlyGrace: number
  missingCheckoutPolicy: 'none' | 'auto_close_shift_end' | 'flag_admin'
}): PunchMetrics {
  const inMs = Date.parse(input.checkInAt)
  let outMs = input.checkOutAt ? Date.parse(input.checkOutAt) : NaN
  let missing_checkout = false

  if (!input.checkOutAt && input.shift && input.missingCheckoutPolicy === 'auto_close_shift_end') {
    outMs = shiftWindowBounds(input.workDate, input.shift, input.timeZone).endMs
  } else if (!input.checkOutAt) {
    missing_checkout = true
    return { work_minutes: 0, late_minutes: 0, early_leave_minutes: 0, overtime_minutes: 0, missing_checkout }
  }

  const rawMinutes = Math.max(0, Math.round((outMs - inMs) / 60_000))
  const unpaid = input.shift?.unpaid_break_minutes ?? 0
  const work_minutes = Math.max(0, rawMinutes - unpaid)

  let late_minutes = 0
  let early_leave_minutes = 0
  let overtime_minutes = 0

  if (input.shift) {
    const graceLate = input.shift.late_grace_minutes ?? input.lateGrace
    const graceEarly = input.shift.early_grace_minutes ?? input.earlyGrace
    const { startMs, endMs } = shiftWindowBounds(input.workDate, input.shift, input.timeZone)
    if (inMs > startMs + graceLate * 60_000) {
      late_minutes = Math.round((inMs - startMs) / 60_000)
    }
    if (outMs < endMs - graceEarly * 60_000) {
      early_leave_minutes = Math.round((endMs - outMs) / 60_000)
    }
    const expected = input.shift.expected_work_minutes
    if (work_minutes > expected) overtime_minutes = work_minutes - expected
  }

  return { work_minutes, late_minutes, early_leave_minutes, overtime_minutes, missing_checkout }
}

/** Resolve local work_date for a punch instant (overnight shifts stay on check-in local date). */
export async function workDateForPunch(companyId: string, warehouseId: string | null, checkInAt: string): Promise<{ workDate: string; timeZone: string }> {
  const timeZone = await resolveWorkTimeZone(companyId, warehouseId)
  return { workDate: instantToLocalDate(checkInAt, timeZone), timeZone }
}

export async function resolveEmployeeShift(
  companyId: string,
  employeeId: string,
  workDate: string,
): Promise<ShiftSnapshot | null> {
  const { data, error } = await getDb().rpc('resolve_employee_shift_v1', {
    p_company: companyId,
    p_employee: employeeId,
    p_date: workDate,
  })
  if (error || !data) return null
  const row = data as Record<string, unknown>
  if (!row.id) return null
  return {
    id: String(row.id),
    name: String(row.name),
    start_local: String(row.start_local),
    end_local: String(row.end_local),
    crosses_midnight: Boolean(row.crosses_midnight),
    paid_break_minutes: Number(row.paid_break_minutes ?? 0),
    unpaid_break_minutes: Number(row.unpaid_break_minutes ?? 0),
    late_grace_minutes: row.late_grace_minutes != null ? Number(row.late_grace_minutes) : null,
    early_grace_minutes: row.early_grace_minutes != null ? Number(row.early_grace_minutes) : null,
    expected_work_minutes: Number(row.expected_work_minutes ?? 480),
  }
}

export async function finalizeCheckOutMetrics(input: {
  companyId: string
  employeeId: string
  warehouseId: string | null
  workDate: string
  punchId: string
  checkInAt: string
  checkOutAt: string
}) {
  const policy = await loadWorkforcePolicy(input.companyId, input.workDate)
  if (!policy.workforce_management_enabled || !policy.work_hours_from_checkin_enabled) {
    return null
  }

  const timeZone = await resolveWorkTimeZone(input.companyId, input.warehouseId)
  const shift = policy.shift_scheduling_enabled
    ? await resolveEmployeeShift(input.companyId, input.employeeId, input.workDate)
    : null

  const metrics = computePunchMetrics({
    workDate: input.workDate,
    checkInAt: input.checkInAt,
    checkOutAt: input.checkOutAt,
    shift,
    timeZone,
    lateGrace: policy.default_late_grace_minutes,
    earlyGrace: policy.default_early_grace_minutes,
    missingCheckoutPolicy: policy.missing_checkout_policy,
  })

  const patch: Record<string, unknown> = {
    shift_template_id: shift?.id ?? null,
    work_minutes: metrics.work_minutes,
    late_minutes: policy.late_early_detection_enabled ? metrics.late_minutes : 0,
    early_leave_minutes: policy.late_early_detection_enabled ? metrics.early_leave_minutes : 0,
    overtime_minutes: metrics.overtime_minutes,
    missing_checkout: metrics.missing_checkout,
    metrics_computed_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  }

  const { error } = await getDb()
    .from('attendance_check_ins')
    .update(patch)
    .eq('id', input.punchId)
    .eq('company_id', input.companyId)

  if (error) return null

  if (policy.overtime_workflow_enabled && metrics.overtime_minutes > 0
    && policy.overtime_payroll_mode !== 'legacy_status') {
    const hours = Math.round((metrics.overtime_minutes / 60) * 100) / 100
    const status = policy.overtime_requires_approval ? 'pending' : 'approved'
    try {
      await getDb().from('overtime_entries').insert({
        company_id: input.companyId,
        employee_id: input.employeeId,
        work_date: input.workDate,
        hours,
        source: 'check_in',
        status,
        check_in_id: input.punchId,
      })
    } catch {
      // optional v12 table
    }
  }

  return metrics
}

export async function recoverMissingCheckouts(companyId: string, today: string, warehouseId?: string | null) {
  const policy = await loadWorkforcePolicy(companyId, today)
  if (!policy.workforce_management_enabled || !policy.work_hours_from_checkin_enabled) {
    return { updated: 0 }
  }
  const timeZone = await resolveWorkTimeZone(companyId, warehouseId ?? null)
  const { data: openRows } = await getDb()
    .from('attendance_check_ins')
    .select('id, employee_id, work_date, check_in_at')
    .eq('company_id', companyId)
    .eq('status', 'open')
    .lt('work_date', today)
    .limit(200)

  const empIds = [...new Set((openRows ?? []).map(r => r.employee_id as string))]
  const whByEmp = new Map<string, string | null>()
  if (empIds.length) {
    const { data: emps } = await getDb().from('employees').select('id, warehouse_id')
      .eq('company_id', companyId).in('id', empIds)
    for (const e of emps ?? []) whByEmp.set(e.id as string, (e.warehouse_id as string | null) ?? null)
  }

  let updated = 0
  for (const row of openRows ?? []) {
    const wh = whByEmp.get(row.employee_id as string) ?? null
    const tz = await resolveWorkTimeZone(companyId, wh)
    const shift = policy.shift_scheduling_enabled
      ? await resolveEmployeeShift(companyId, row.employee_id as string, row.work_date as string)
      : null
    let checkOutAt: string | null = null
    if (policy.missing_checkout_policy === 'auto_close_shift_end' && shift) {
      const { endMs } = shiftWindowBounds(row.work_date as string, shift, tz)
      checkOutAt = new Date(endMs).toISOString()
    } else if (policy.missing_checkout_policy === 'flag_admin') {
      await getDb().from('attendance_check_ins').update({
        missing_checkout: true,
        metrics_computed_at: new Date().toISOString(),
      }).eq('id', row.id)
      updated += 1
      continue
    } else {
      continue
    }

    if (checkOutAt) {
      await getDb().from('attendance_check_ins').update({
        check_out_at: checkOutAt,
        status: 'complete',
      }).eq('id', row.id)
      await finalizeCheckOutMetrics({
        companyId,
        employeeId: row.employee_id as string,
        warehouseId: (wh as string) ?? null,
        workDate: row.work_date as string,
        punchId: row.id as string,
        checkInAt: row.check_in_at as string,
        checkOutAt,
      })
      updated += 1
    }
  }
  return { updated, timeZone }
}