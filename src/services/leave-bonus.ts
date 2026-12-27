import { getDb } from '../db/supabase.js'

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
  companyId: string
  from: string
  to: string
  statuses?: string[]
}): Promise<number> {
  const statuses = opts.statuses?.length ? opts.statuses : ['L']
  const { count, error } = await getDb()
    .from('attendance_records')
    .select('date', { count: 'exact', head: true })
    .eq('company_id', opts.companyId)
    .eq('employee_id', opts.employeeId)
    .gte('date', opts.from)
    .lte('date', opts.to)
    .in('status', statuses)

  if (error || count == null) throw new Error('Unable to count leave days.')
  return count
}

type BonusScope = {
  companyId: string
  warehouseIds: string[] | null
  ruleId: string
  employeeIds?: string[]
}

export class BonusRequestError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

type Employee = { id: string; emp_code: string; name: string }

async function selectedEmployees(scope: BonusScope) {
  const { companyId, warehouseIds, employeeIds } = scope
  const requested = employeeIds === undefined ? null : new Set(employeeIds)
  const employees = new Map<string, Employee>()
  if (requested?.size === 0) return employees

  // The server can cap a page below the requested size. Advance by the actual
  // number received, and require one stable, complete set before computing.
  let total: number | undefined
  do {
    let query = getDb().from('employees')
      .select('id, emp_code, name, company_id, warehouse_id, is_active', { count: 'exact' })
      .eq('company_id', companyId).eq('is_active', true)
      .order('id')
    if (warehouseIds) query = query.in('warehouse_id', warehouseIds)
    if (requested) query = query.in('id', [...requested])

    const { data, error, count } = await query.range(employees.size, employees.size + 499)
    if (error || !data || count == null || (total !== undefined && count !== total)
      || (!data.length && employees.size < count) || employees.size + data.length > count) {
      throw new Error('Incomplete employee lookup.')
    }
    total = count
    for (const emp of data) {
      if (!emp.id || employees.has(emp.id) || emp.company_id !== companyId || !emp.is_active
        || (warehouseIds && !warehouseIds.includes(emp.warehouse_id))
        || (requested && !requested.has(emp.id))) {
        throw new Error('Invalid employee lookup.')
      }
      employees.set(emp.id, { id: emp.id, name: emp.name, emp_code: emp.emp_code })
    }
  } while (employees.size < total)

  if (requested && employees.size !== requested.size) {
    throw new BonusRequestError(400, 'One or more selected employees are unavailable.')
  }
  return employees
}

export async function computeRuleForEmployees(scope: BonusScope) {
  const { companyId, ruleId, warehouseIds } = scope
  if (!companyId?.trim() || (warehouseIds !== null && !warehouseIds?.length)) {
    throw new BonusRequestError(403, 'Company and warehouse access required.')
  }
  const db = getDb()
  const { data: rule, error } = await db.from('leave_bonus_rules').select('*')
    .eq('id', ruleId).eq('company_id', companyId).maybeSingle()
  if (error) throw new Error('Unable to load leave bonus rule.')
  if (!rule || rule.id !== ruleId || rule.company_id !== companyId) {
    throw new BonusRequestError(404, 'Rule not found')
  }

  const employees = await selectedEmployees(scope)
  if (!employees.size) return []

  const rows = []
  for (const emp of employees.values()) {
    const leaveDays = await countLeaveDays({
      employeeId: emp.id,
      companyId,
      from: rule.period_start,
      to: rule.period_end,
      statuses: rule.count_statuses,
    })
    const eligible = leaveDays <= Number(rule.max_leave_days)
    rows.push({
      employee_id: emp.id,
      company_id: companyId,
      rule_id: rule.id,
      leave_days: leaveDays,
      eligible,
      bonus_amount: eligible ? Number(rule.bonus_amount) : 0,
      notes: eligible
        ? `≤ ${rule.max_leave_days} leaves — bonus eligible`
        : `> ${rule.max_leave_days} leaves — not eligible`,
      finalized_at: new Date().toISOString(),
    })
  }

  // Finish every read before issuing the upsert. A lost or truncated response
  // cannot establish whether the rows were saved.
  try {
    const { data, error: writeError } = await db.from('employee_period_bonuses')
      .upsert(rows, { onConflict: 'employee_id,rule_id' }).select('*')
    if (writeError || !data || data.length !== employees.size) throw new Error()
    const seen = new Set<string>()
    return data.map(saved => {
      const employee = employees.get(saved.employee_id)
      if (!employee || seen.has(employee.id) || saved.rule_id !== ruleId || saved.company_id !== companyId) {
        throw new Error()
      }
      seen.add(employee.id)
      return { ...saved, employee }
    })
  } catch {
    throw new BonusRequestError(500, 'Unable to confirm bonus saves. Check results before retrying.')
  }
}
