import { getDb } from '../db/supabase.js'

export type LeaveBonusRule = {
  id: string
  code: string
  label: string
  period_type: string
  period_start: string
  period_end: string
  max_leave_days: number
  bonus_amount: number
  count_statuses: string[]
  is_active: boolean
}

export type PeriodWindow = { key: string; label: string; from: string; to: string }

function iso(d: Date) {
  return d.toISOString().slice(0, 10)
}

function startOfMonth(year: number, month: number) {
  return iso(new Date(Date.UTC(year, month - 1, 1)))
}

function endOfMonth(year: number, month: number) {
  return iso(new Date(Date.UTC(year, month, 0)))
}

/** Calendar leave windows for track-record UI (Q1–Q4, H1/H2, year). */
export function leaveWindowsForYear(year: number): PeriodWindow[] {
  return [
    { key: 'q1', label: 'Q1 (Jan–Mar)', from: startOfMonth(year, 1), to: endOfMonth(year, 3) },
    { key: 'q2', label: 'Q2 (Apr–Jun)', from: startOfMonth(year, 4), to: endOfMonth(year, 6) },
    { key: 'q3', label: 'Q3 (Jul–Sep)', from: startOfMonth(year, 7), to: endOfMonth(year, 9) },
    { key: 'q4', label: 'Q4 (Oct–Dec)', from: startOfMonth(year, 10), to: endOfMonth(year, 12) },
    { key: 'h1', label: '6 months (Jan–Jun)', from: startOfMonth(year, 1), to: endOfMonth(year, 6) },
    { key: 'h2', label: '6 months (Jul–Dec)', from: startOfMonth(year, 7), to: endOfMonth(year, 12) },
    { key: 'year', label: `Full year ${year}`, from: startOfMonth(year, 1), to: endOfMonth(year, 12) },
  ]
}

export async function countLeaveDays(opts: {
  employeeId: string
  from: string
  to: string
  statuses?: string[]
}): Promise<number> {
  const statuses = opts.statuses?.length ? opts.statuses : ['L']
  const { data, error } = await getDb()
    .from('attendance_records')
    .select('date, status')
    .eq('employee_id', opts.employeeId)
    .gte('date', opts.from)
    .lte('date', opts.to)
    .in('status', statuses)

  if (error) throw error
  return (data ?? []).length
}

export async function computeRuleForEmployees(rule: LeaveBonusRule, employeeIds?: string[]) {
  const db = getDb()
  let empQuery = db.from('employees').select('id, emp_code, name, is_active').eq('is_active', true)
  if (employeeIds?.length) empQuery = empQuery.in('id', employeeIds)
  const { data: employees, error: e1 } = await empQuery
  if (e1) throw e1

  const statuses = rule.count_statuses?.length ? rule.count_statuses : ['L']
  const results = []

  for (const emp of employees ?? []) {
    const leaveDays = await countLeaveDays({
      employeeId: emp.id,
      from: rule.period_start,
      to: rule.period_end,
      statuses,
    })
    const eligible = leaveDays <= Number(rule.max_leave_days)
    const bonusAmount = eligible ? Number(rule.bonus_amount) : 0
    const row = {
      employee_id: emp.id,
      rule_id: rule.id,
      leave_days: leaveDays,
      eligible,
      bonus_amount: bonusAmount,
      notes: eligible
        ? `≤ ${rule.max_leave_days} leaves — bonus eligible`
        : `> ${rule.max_leave_days} leaves — not eligible`,
      finalized_at: new Date().toISOString(),
    }

    const { data: saved, error } = await db
      .from('employee_period_bonuses')
      .upsert(row, { onConflict: 'employee_id,rule_id' })
      .select('*')
      .single()
    if (error) throw error

    results.push({
      ...saved,
      employee: { id: emp.id, emp_code: emp.emp_code, name: emp.name },
    })
  }

  return results
}
