import { getDb } from '../db/supabase.js'
import { resolveAutoMarkStatusCode } from '../lib/attendance-auto-codes.js'
import { isDateWithinEmployment } from '../lib/employee-eligibility.js'
import {
  classifyDay,
  readAttendancePolicy,
} from './attendance-calendar.js'

export type AutoMarkResult = {
  date: string
  warehouse_id: string | null
  status: string | null
  eligible: number
  marked: number
  skipped_existing: number
  skipped_protected: number
  skipped_policy: number
  error?: string
}

async function eligibleBlankEmployees(
  companyId: string,
  warehouseId: string | null,
  date: string,
) {
  const db = getDb()
  let empQ = db
    .from('employees')
    .select('id, warehouse_id, joining_date, exit_date, last_working_day')
    .eq('company_id', companyId)
    .eq('is_active', true)
    .lte('joining_date', date)
  if (warehouseId) empQ = empQ.eq('warehouse_id', warehouseId)

  const { data: employees, error } = await empQ
  if (error || !employees) throw new Error(error?.message ?? 'Unable to load employees for auto-mark')
  if (employees.length === 0) {
    return { blanks: [] as Array<{ employee_id: string; warehouse_id: string | null }>, skippedExisting: 0, skippedProtected: 0 }
  }

  const ids = employees.map(e => e.id)
  const month = Number(date.slice(5, 7))
  const year = Number(date.slice(0, 4))

  const [marksRead, approvedRead, finalizedRead] = await Promise.all([
    db.from('attendance_records').select('employee_id').eq('company_id', companyId).eq('date', date).in('employee_id', ids),
    db.from('attendance_requests').select('employee_id, date_from, date_to')
      .eq('company_id', companyId).eq('status', 'approved').in('employee_id', ids)
      .lte('date_from', date),
    db.from('monthly_salary').select('employee_id')
      .eq('company_id', companyId).eq('month', month).eq('year', year).eq('is_finalized', true)
      .in('employee_id', ids),
  ])

  if ([marksRead, approvedRead, finalizedRead].some(read => read.error || !read.data)) {
    throw new Error('Could not verify existing attendance, approved requests and finalized payroll.')
  }
  const marks = marksRead.data
  const approved = approvedRead.data
  const finalized = finalizedRead.data
  const marked = new Set((marks ?? []).map(m => m.employee_id))
  const protectedIds = new Set((finalized ?? []).map(f => f.employee_id))
  for (const r of approved ?? []) {
    const to = r.date_to ?? r.date_from
    if (r.date_from <= date && to >= date) protectedIds.add(r.employee_id)
  }

  const blanks: Array<{ employee_id: string; warehouse_id: string | null }> = []
  let skippedExisting = 0
  let skippedProtected = 0
  for (const e of employees) {
    if (!isDateWithinEmployment(date, e)) continue
    if (marked.has(e.id)) {
      skippedExisting += 1
      continue
    }
    if (protectedIds.has(e.id)) {
      skippedProtected += 1
      continue
    }
    blanks.push({ employee_id: e.id, warehouse_id: e.warehouse_id })
  }
  return { blanks, skippedExisting, skippedProtected }
}

/** Auto-mark WO/HD for blank, unprotected rows only via save_attendance_day_v1 (insert-only). */
export async function autoMarkCalendarDay(input: {
  companyId: string
  warehouseId: string | null
  date: string
  forceStatus?: 'WO' | 'HD' | null
}): Promise<AutoMarkResult> {
  const { companyId, warehouseId, date } = input
  const policy = await readAttendancePolicy(companyId)
  if (!policy) throw new Error('Attendance policy unavailable')
  const day = await classifyDay(companyId, warehouseId, date, policy)

  let status: 'WO' | 'HD' | null = null
  if (day.kind === 'holiday' && policy.auto_mark_holidays) status = 'HD'
  else if (day.kind === 'weekly_off' && policy.auto_mark_weekly_offs) status = 'WO'
  if (input.forceStatus && input.forceStatus !== status) throw new Error('Calendar and requested attendance do not match.')

  if (!status) {
    return {
      date, warehouse_id: warehouseId, status: null,
      eligible: 0, marked: 0, skipped_existing: 0, skipped_protected: 0, skipped_policy: 1,
    }
  }

  const resolved = await resolveAutoMarkStatusCode(
    companyId,
    status === 'HD' ? 'holiday' : 'weekly_off',
  )
  if ('error' in resolved) {
    return {
      date, warehouse_id: warehouseId, status,
      eligible: 0, marked: 0, skipped_existing: 0, skipped_protected: 0, skipped_policy: 1,
      error: resolved.error,
    }
  }
  status = resolved.code

  try {
    const { blanks, skippedExisting, skippedProtected } = await eligibleBlankEmployees(
      companyId, warehouseId, date,
    )
    if (blanks.length === 0) {
      return {
        date, warehouse_id: warehouseId, status,
        eligible: 0, marked: 0, skipped_existing: skippedExisting, skipped_protected: skippedProtected,
        skipped_policy: 0,
      }
    }

    const changes = blanks.map(b => ({
      op: 'set' as const,
      employee_id: b.employee_id,
      warehouse_id: b.warehouse_id,
      status,
      expected: null,
    }))

    const warehouses = warehouseId ? [warehouseId] : null
    const { data, error } = await getDb().rpc('save_attendance_day_v1', {
      p_company: companyId,
      p_warehouses: warehouses,
      p_date: date,
      p_changes: changes,
    })

    if (error) {
      return {
        date, warehouse_id: warehouseId, status,
        eligible: blanks.length, marked: 0,
        skipped_existing: skippedExisting, skipped_protected: skippedProtected, skipped_policy: 0,
        error: error.message,
      }
    }

    const expected = new Set(blanks.map(b => b.employee_id))
    const marked = Array.isArray(data) ? data.filter(row =>
      row.status === status && !!row.revision && expected.delete(row.employee_id)).length : 0
    if (marked !== blanks.length) throw new Error('Could not verify all automatic marks.')
    return {
      date, warehouse_id: warehouseId, status,
      eligible: blanks.length, marked,
      skipped_existing: skippedExisting, skipped_protected: skippedProtected, skipped_policy: 0,
    }
  } catch (e) {
    return {
      date, warehouse_id: warehouseId, status,
      eligible: 0, marked: 0, skipped_existing: 0, skipped_protected: 0, skipped_policy: 0,
      error: e instanceof Error ? e.message : 'Auto-mark failed',
    }
  }
}

export async function autoMarkRange(input: {
  companyId: string
  warehouseId: string | null
  from: string
  to: string
}): Promise<{ results: AutoMarkResult[] }> {
  const results: AutoMarkResult[] = []
  const start = Date.parse(input.from)
  const end = Date.parse(input.to)
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) {
    return { results: [] }
  }
  const maxDays = 62
  let cursor = start
  let n = 0
  while (cursor <= end && n < maxDays) {
    const iso = new Date(cursor).toISOString().slice(0, 10)
    results.push(await autoMarkCalendarDay({
      companyId: input.companyId,
      warehouseId: input.warehouseId,
      date: iso,
    }))
    cursor += 86400000
    n += 1
  }
  return { results }
}
