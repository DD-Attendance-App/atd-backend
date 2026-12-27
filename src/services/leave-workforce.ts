import { getDb } from '../db/supabase.js'
import { isDateWithinEmployment } from '../lib/employee-eligibility.js'
import { classifyDay } from './attendance-calendar.js'
import { loadWorkforcePolicy } from './workforce-policy.js'

export function leaveDaysForRequest(input: {
  request_type: string
  date_from: string
  date_to: string | null
  leave_days?: number | null
}): number {
  if (input.leave_days != null && Number.isFinite(input.leave_days)) return Number(input.leave_days)
  const end = input.date_to ?? input.date_from
  const span = Math.round((Date.parse(end) - Date.parse(input.date_from)) / 86400000) + 1
  if (input.request_type === 'half_day') return 0.5
  return Math.max(1, span)
}

export async function computeChargeableLeaveDays(input: {
  companyId: string
  employeeId: string
  warehouseId: string | null
  request_type: string
  date_from: string
  date_to: string | null
}): Promise<number> {
  if (input.request_type === 'half_day') return 0.5

  const end = input.date_to ?? input.date_from
  let charge = 0
  let cursor = Date.parse(input.date_from)
  const endMs = Date.parse(end)
  while (cursor <= endMs) {
    const iso = new Date(cursor).toISOString().slice(0, 10)
    const day = await classifyDay(input.companyId, input.warehouseId, iso)
    if (day.kind === 'working') charge += 1
    cursor += 86400000
  }
  return Math.max(charge, 0)
}

export async function assertLeaveRequestAllowed(input: {
  companyId: string
  employeeId: string
  warehouseId?: string | null
  request_type: string
  date_from: string
  leave_type_id?: string | null
  leave_days?: number | null
  date_to?: string | null
  cancels_request_id?: string | null
}): Promise<{ ok: true; leave_days?: number } | { ok: false; error: string }> {
  const policy = await loadWorkforcePolicy(input.companyId, input.date_from)
  if (!policy.workforce_management_enabled || !policy.leave_balance_enabled) {
    return { ok: true }
  }
  if (!['leave', 'half_day', 'leave_cancel'].includes(input.request_type)) {
    return { ok: true }
  }
  if (!input.leave_type_id) {
    return { ok: false, error: 'Select a leave type when leave balance tracking is enabled.' }
  }

  const { data: emp } = await getDb().from('employees')
    .select('joining_date, exit_date, last_working_day, is_active, warehouse_id')
    .eq('id', input.employeeId).eq('company_id', input.companyId).maybeSingle()
  if (!emp?.is_active) return { ok: false, error: 'Employee is not active.' }
  if (!isDateWithinEmployment(input.date_from, emp)) {
    return { ok: false, error: 'Leave is outside employment dates.' }
  }
  const rangeEnd = input.date_to ?? input.date_from
  if (!isDateWithinEmployment(rangeEnd, emp)) {
    return { ok: false, error: 'Leave extends beyond last working day.' }
  }

  let days = input.leave_days != null && Number.isFinite(input.leave_days)
    ? Number(input.leave_days)
    : await computeChargeableLeaveDays({
        companyId: input.companyId,
        employeeId: input.employeeId,
        warehouseId: input.warehouseId ?? emp.warehouse_id ?? null,
        request_type: input.request_type,
        date_from: input.date_from,
        date_to: input.date_to ?? null,
      })

  if (input.request_type === 'leave_cancel') {
    if (input.cancels_request_id) {
      const { data: orig } = await getDb().from('attendance_requests')
        .select('id, status, leave_days')
        .eq('id', input.cancels_request_id)
        .eq('employee_id', input.employeeId)
        .maybeSingle()
      if (!orig || orig.status !== 'approved') {
        return { ok: false, error: 'Original approved leave request not found.' }
      }
      if (orig.leave_days != null) days = Number(orig.leave_days)
    }
    return { ok: true, leave_days: days }
  }

  const { data: bal } = await getDb()
    .from('leave_balances')
    .select('balance_days')
    .eq('employee_id', input.employeeId)
    .eq('leave_type_id', input.leave_type_id)
    .maybeSingle()

  const { data: lt } = await getDb()
    .from('leave_types')
    .select('annual_limit_days, counts_against_balance, effective_from, effective_to')
    .eq('id', input.leave_type_id)
    .eq('company_id', input.companyId)
    .eq('is_active', true)
    .maybeSingle()

  if (!lt) return { ok: false, error: 'Leave type is not available.' }
  if (lt.effective_from && input.date_from < lt.effective_from) {
    return { ok: false, error: 'Leave type is not effective for this date.' }
  }
  if (lt.effective_to && input.date_from > lt.effective_to) {
    return { ok: false, error: 'Leave type has expired for this date.' }
  }
  if (lt.counts_against_balance === false) return { ok: true, leave_days: days }

  const balance = Number(bal?.balance_days ?? 0)
  if (balance + 0.001 < days) {
    return { ok: false, error: `Insufficient leave balance (${balance} days available, ${days} charged).` }
  }
  if (lt.annual_limit_days != null && days > Number(lt.annual_limit_days)) {
    return { ok: false, error: 'Request exceeds annual limit for this leave type.' }
  }

  const { data: pending } = await getDb().from('attendance_requests')
    .select('id, date_from, date_to')
    .eq('employee_id', input.employeeId)
    .eq('status', 'pending')
    .in('request_type', ['leave', 'half_day'])
  const overlaps = (pending ?? []).some(r => {
    const to = r.date_to ?? r.date_from
    return r.date_from <= rangeEnd && to >= input.date_from
  })
  if (overlaps) {
    return { ok: false, error: 'A pending leave request already overlaps this period.' }
  }

  return { ok: true, leave_days: days }
}