import type { FastifyPluginAsync } from 'fastify'
import ExcelJS from 'exceljs'
import { getDb } from '../db/supabase.js'
import type { SalaryCalculation } from '../lib/salary-calculator.js'
import { computeEmployeeSalary } from '../services/salary.js'
import {
  addSheetHeader,
  autoWidth,
  centerCols,
  moneyCols,
  styleDataRow,
  styleHeaderRow,
  workbookBuffer,
} from '../lib/excel-style.js'
import { fetchAllPaged } from '../lib/paginate-supabase.js'
import { resolveWarehouseFilter } from '../lib/warehouse-scope.js'

const MONTH_NAMES = [
  '', 'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
]

type Emp = {
  id: string
  emp_code: string
  name: string
  monthly_salary: number
  phone?: string | null
  joining_date?: string | null
  warehouse_id?: string | null
  warehouses?: { id: string; code: string; name: string } | { id: string; code: string; name: string }[] | null
}

function warehouseNameOf(emp: Emp) {
  const w = emp.warehouses
  if (!w) return ''
  const one = Array.isArray(w) ? w[0] : w
  return one?.name ?? ''
}

type Bank = {
  employee_id: string
  account_name?: string | null
  bank_name?: string | null
  account_number?: string | null
  ifsc?: string | null
  upi_id?: string | null
}

type AttRow = { employee_id: string; date: string; status: string }
type AdvRow = {
  employee_id: string
  date: string
  amount: number
  description?: string | null
  deduct_month?: number | null
  deduct_year?: number | null
  is_deducted?: boolean | null
}

function round2(n: number) {
  return Math.round(n * 100) / 100
}

function sendWorkbook(
  reply: { header: (k: string, v: string) => unknown; send: (b: Buffer) => unknown },
  buf: Buffer,
  filename: string,
) {
  reply.header('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
  reply.header('Content-Disposition', `attachment; filename="${filename}"`)
  reply.header('Content-Length', String(buf.length))
  return reply.send(buf)
}

export const reportRoutes: FastifyPluginAsync = async (app) => {
  app.get('/api/admin/reports', {
    preHandler: [app.authenticateAdmin, app.requirePermission('reports:export')],
  }, async (req, reply) => {
    const q = req.query as { type?: string; month?: string; year?: string; warehouse_id?: string }
    const type = q.type || 'salary'
    const month = Number(q.month)
    const year = Number(q.year)
    if (!month || !year) return reply.code(400).send({ error: 'month and year required' })

    const scope = resolveWarehouseFilter(req.admin!, q.warehouse_id, reply)
    if (!scope.ok) return

    const needAttendance = type === 'attendance' || type === 'full'
    const needSalary = type === 'salary' || needAttendance
    const needAdvances = type === 'advances' || needAttendance
    const needBank = needAttendance || type === 'bank'
    const needAmounts = type === 'amounts' || type === 'full'
    const needSettings = type === 'settings' || type === 'full'
    const companyId = req.admin!.company_id
    if (!companyId && (needSalary || needAmounts || needSettings)) {
      return reply.code(403).send({ error: 'Select a company first.' })
    }

    const reportFailure = () => reply.code(500).send({ error: 'Unable to prepare the report. Please retry.' })
    const db = getDb()
    const monthLabel = `${MONTH_NAMES[month]} ${year}`
    const daysInMonth = new Date(year, month, 0).getDate()

    let warehouseTitle = 'All warehouses'
    if (scope.filterIds?.length === 1) {
      const warehouse = await Promise.resolve(
        db.from('warehouses').select('id, code, name').eq('id', scope.filterIds[0]).maybeSingle(),
      ).catch(() => null)
      if (!warehouse || warehouse.error) return reportFailure()
      const wh = warehouse.data
      if (wh) warehouseTitle = `${wh.name} (${wh.code})`
    } else if (scope.filterIds && scope.filterIds.length > 1) {
      warehouseTitle = `${scope.filterIds.length} warehouses`
    }

    const generated = `Warehouse: ${warehouseTitle} · Generated: ${new Date().toLocaleString('en-IN')}`
    const reportScope = warehouseTitle
    const warehouseId = scope.filterIds?.length === 1 ? scope.filterIds[0] : ''

    let empQuery = db.from('employees')
      .select('id, emp_code, name, monthly_salary, phone, joining_date, warehouse_id, warehouses(id, code, name)')
      .eq('is_active', true)
      .order('emp_code')
    if (companyId) empQuery = empQuery.eq('company_id', companyId)
    if (scope.filterIds?.length === 1) empQuery = empQuery.eq('warehouse_id', scope.filterIds[0])
    else if (scope.filterIds && scope.filterIds.length > 1) empQuery = empQuery.in('warehouse_id', scope.filterIds)

    const inputs = await Promise.all([
      empQuery,
      db.from('advance_payments').select('*').eq('deduct_month', month).eq('deduct_year', year),
      db.from('advance_payments').select('*').order('date', { ascending: false }),
      db.from('employee_bank_details').select('*'),
      needSettings
        ? db.from('attendance_settings').select('code, label, calc_type, fixed_amount, multiplier, is_active')
          .eq('company_id', companyId).order('sort_order')
        : { data: [], error: null },
    ]).catch(() => null)
    if (!inputs) return reportFailure()
    const [
      { data: employees, error: e1 },
      { data: monthAdvances, error: e3 },
      { data: allAdvances, error: e4 },
      { data: banks, error: e5 },
      { data: settings, error: e6 },
    ] = inputs
    if (e1 || e3 || e4 || e6 || !employees) return reportFailure()

    let attendance: AttRow[] = []
    if (needAttendance || needAmounts) {
      const paged = await fetchAllPaged<AttRow>(async (from, to) => {
        const res = await db.from('attendance_records').select('employee_id, date, status', { count: 'exact' })
          .eq('company_id', companyId).eq('month', month).eq('year', year)
          .order('employee_id').order('date')
          .range(from, to)
        return { data: res.data, error: res.error, count: res.count }
      })
      if (paged.error) return reportFailure()
      attendance = paged.rows
    }
    if (e5 && !/does not exist|relation|schema cache/i.test(e5.message)) return reportFailure()

    const emps = employees as Emp[]
    const att = attendance
    const advMonth = (monthAdvances ?? []) as AdvRow[]
    const advAll = (allAdvances ?? []) as AdvRow[]
    const bankList = (e5 ? [] : (banks ?? [])) as Bank[]
    const bankByEmp = new Map(bankList.map(b => [b.employee_id, b]))
    const empById = new Map(emps.map(e => [e.id, e]))
    const empIds = new Set(emps.map(e => e.id))

    // Pair each selected employee with a complete result before creating any sheets.
    const payroll: { emp: Emp; salary: SalaryCalculation; dayRates: Map<string, number> }[] = []
    if (needSalary || needAmounts) {
      try {
        for (const emp of emps) {
          const salary = await computeEmployeeSalary({
            employeeId: emp.id, companyId, month, year, includeDayAmounts: needAmounts,
          })
          if (!salary || salary.employee?.id !== emp.id || !Number.isFinite(salary.perDay)) {
            return reportFailure()
          }
          if (needSalary && ![
            salary.presentDays, salary.absentDays, salary.halfDays, salary.extraDays,
            salary.otAmount, salary.additionalWork, salary.advanceTotal, salary.otherDeductions,
            salary.grossEarning, salary.payableAmount, salary.paidAmount, salary.balanceAmount,
          ].every(Number.isFinite)) return reportFailure()
          const dayRates = new Map<string, number>()
          if (needAmounts) {
            for (const { code, dayAmount } of salary.typeBreakdown) {
              if (dayAmount == null || !Number.isFinite(dayAmount) || dayRates.has(code)) return reportFailure()
              dayRates.set(code, dayAmount)
            }
          }
          payroll.push({ emp, salary, dayRates })
        }
      } catch {
        return reportFailure()
      }
    }

    const wb = new ExcelJS.Workbook()
    wb.creator = 'DDW Attendance'
    wb.created = new Date()

    if (needAttendance) {
      const ws = wb.addWorksheet('Attendance', {
        views: [{ state: 'frozen', ySplit: 4, xSplit: 4 }],
      })
      const dayCols = daysInMonth
      const tailHeaders = [
        'Present', 'Absent', 'Half', 'Extra / OT',
        'OT / Bonus ₹', 'Additional ₹', 'Advance ₹',
        'Gross ₹', 'Payable ₹', 'Paid ₹', 'Balance ₹',
        'Bank Name', 'Account Name', 'Account No', 'IFSC', 'UPI',
      ]
      const headers = ['S.No', 'Warehouse', 'Emp Code', 'Name', 'Monthly Salary', ...Array.from({ length: dayCols }, (_, i) => String(i + 1)), ...tailHeaders]
      addSheetHeader(ws, `DDW ATTENDANCE — ${monthLabel} · ${reportScope}`, generated, headers.length)

      const headerRow = ws.addRow(headers)
      styleHeaderRow(headerRow)

      const dataStart = headerRow.number + 1
      payroll.forEach(({ emp, salary: s }, i) => {
        const bank = bankByEmp.get(emp.id)
        const days: string[] = []
        for (let d = 1; d <= daysInMonth; d++) {
          const ds = `${year}-${String(month).padStart(2, '0')}-${String(d).padStart(2, '0')}`
          const rec = att.find(a => a.employee_id === emp.id && a.date === ds)
          days.push(rec?.status ?? '')
        }
        const row = ws.addRow([
          i + 1, warehouseNameOf(emp), emp.emp_code, emp.name, Number(emp.monthly_salary) || 0,
          ...days,
          s.presentDays, s.absentDays, s.halfDays, s.extraDays,
          round2(s.otAmount), round2(s.additionalWork), round2(s.advanceTotal),
          round2(s.grossEarning), round2(s.payableAmount), round2(s.paidAmount), round2(s.balanceAmount),
          bank?.bank_name ?? '', bank?.account_name ?? '', bank?.account_number ?? '', bank?.ifsc ?? '', bank?.upi_id ?? '',
        ])
        styleDataRow(row, i % 2 === 1)
      })
      const dataEnd = ws.lastRow?.number ?? dataStart
      // col: 1 S.No, 2 WH, 3 Code, 4 Name, 5 Salary, then days...
      const moneyStart = 5 + dayCols + 4 + 1
      moneyCols(ws, [5, ...Array.from({ length: 7 }, (_, i) => moneyStart + i)], dataStart, dataEnd)
      centerCols(ws, [1, 3, ...Array.from({ length: dayCols }, (_, i) => 6 + i), ...Array.from({ length: 4 }, (_, i) => 6 + dayCols + i)], dataStart, dataEnd)
      autoWidth(ws, 5, 16)
      ws.getColumn(2).width = 16
      ws.getColumn(4).width = 22
      for (let d = 1; d <= dayCols; d++) ws.getColumn(5 + d).width = 4.5
    }

    if (needSalary) {
      const ws = wb.addWorksheet('Salary', {
        views: [{ state: 'frozen', ySplit: 4 }],
      })
      const headers = [
        'S.No', 'Warehouse', 'Emp Code', 'Name', 'Phone', 'Joining', 'Monthly Salary', 'Per Day',
        'Present', 'Absent', 'Half', 'Extra Days',
        'OT/Bonus', 'Additional Work', 'Advance', 'Other Deduction',
        'Gross', 'Payable', 'Paid', 'Balance',
        'Bank Name', 'Account No', 'IFSC', 'UPI',
      ]
      addSheetHeader(ws, `DDW SALARY — ${monthLabel} · ${reportScope}`, generated, headers.length)
      styleHeaderRow(ws.addRow(headers))

      const dataStart = 5
      payroll.forEach(({ emp, salary: s }, i) => {
        const bank = bankByEmp.get(emp.id)
        const row = ws.addRow([
          i + 1,
          warehouseNameOf(emp),
          emp.emp_code,
          emp.name,
          emp.phone ?? '',
          emp.joining_date?.slice(0, 10) ?? '',
          Number(emp.monthly_salary) || 0,
          round2(s.perDay),
          s.presentDays,
          s.absentDays,
          s.halfDays,
          s.extraDays,
          round2(s.otAmount),
          round2(s.additionalWork),
          round2(s.advanceTotal),
          round2(s.otherDeductions),
          round2(s.grossEarning),
          round2(s.payableAmount),
          round2(s.paidAmount),
          round2(s.balanceAmount),
          bank?.bank_name ?? '',
          bank?.account_number ?? '',
          bank?.ifsc ?? '',
          bank?.upi_id ?? '',
        ])
        styleDataRow(row, i % 2 === 1)
      })
      const dataEnd = ws.lastRow?.number ?? dataStart
      moneyCols(ws, [7, 8, 13, 14, 15, 16, 17, 18, 19, 20], dataStart, dataEnd)
      centerCols(ws, [1, 3, 9, 10, 11, 12], dataStart, dataEnd)
      autoWidth(ws, 9, 18)
      ws.getColumn(2).width = 16
      ws.getColumn(4).width = 22
      ws.getColumn(6).width = 12
      ws.getColumn(21).width = 16
      ws.getColumn(22).width = 16
    }

    if (needAdvances) {
      const ws = wb.addWorksheet('Advances', { views: [{ state: 'frozen', ySplit: 4 }] })
      const headers = ['Date', 'Warehouse', 'Emp Code', 'Name', 'Amount', 'Description', 'Deduct Month', 'Deduct Year', 'Status']
      addSheetHeader(ws, `DDW ADVANCES — ${monthLabel} · ${reportScope}`, generated, headers.length)
      styleHeaderRow(ws.addRow(headers))

      const source = type === 'advances' ? advAll : advMonth
      let i = 0
      for (const a of source) {
        if (!empIds.has(a.employee_id)) continue
        const emp = empById.get(a.employee_id)
        const row = ws.addRow([
          a.date,
          emp ? warehouseNameOf(emp) : '',
          emp?.emp_code ?? '',
          emp?.name ?? '',
          Number(a.amount) || 0,
          a.description ?? '',
          a.deduct_month ? MONTH_NAMES[a.deduct_month] : '',
          a.deduct_year ?? '',
          a.is_deducted ? 'Deducted' : 'Pending',
        ])
        styleDataRow(row, i % 2 === 1)
        i++
      }

      if (type === 'attendance' || type === 'full') {
        ws.addRow([])
        const sub = ws.addRow(['All advances (active employees in scope)'])
        sub.font = { bold: true, size: 11 }
        const h2 = ws.addRow(headers)
        styleHeaderRow(h2)
        let j = 0
        for (const a of advAll) {
          if (!empIds.has(a.employee_id)) continue
          const emp = empById.get(a.employee_id)
          const row = ws.addRow([
            a.date, emp ? warehouseNameOf(emp) : '', emp?.emp_code ?? '', emp?.name ?? '', Number(a.amount) || 0,
            a.description ?? '',
            a.deduct_month ? MONTH_NAMES[a.deduct_month] : '',
            a.deduct_year ?? '',
            a.is_deducted ? 'Deducted' : 'Pending',
          ])
          styleDataRow(row, j % 2 === 1)
          j++
        }
      }

      const dataEnd = ws.lastRow?.number ?? 5
      moneyCols(ws, [5], 5, dataEnd)
      centerCols(ws, [1, 3, 7, 8, 9], 5, dataEnd)
      autoWidth(ws, 10, 24)
      ws.getColumn(2).width = 16
      ws.getColumn(4).width = 22
      ws.getColumn(6).width = 28
    }

    if (needBank) {
      const ws = wb.addWorksheet('Bank Details', { views: [{ state: 'frozen', ySplit: 4 }] })
      const headers = ['Warehouse', 'Emp Code', 'Name', 'Account Name', 'Bank Name', 'Account Number', 'IFSC', 'UPI', 'Monthly Salary']
      addSheetHeader(ws, `DDW EMPLOYEE BANK DETAILS · ${reportScope}`, generated, headers.length)
      styleHeaderRow(ws.addRow(headers))
      emps.forEach((emp, i) => {
        const bank = bankByEmp.get(emp.id)
        const row = ws.addRow([
          warehouseNameOf(emp),
          emp.emp_code, emp.name,
          bank?.account_name ?? '', bank?.bank_name ?? '',
          bank?.account_number ?? '', bank?.ifsc ?? '', bank?.upi_id ?? '',
          Number(emp.monthly_salary) || 0,
        ])
        styleDataRow(row, i % 2 === 1)
      })
      const dataEnd = ws.lastRow?.number ?? 5
      moneyCols(ws, [9], 5, dataEnd)
      centerCols(ws, [2, 7], 5, dataEnd)
      autoWidth(ws, 12, 26)
      ws.getColumn(1).width = 16
      ws.getColumn(3).width = 22
    }

    if (needAmounts) {
      const ws = wb.addWorksheet('Day Amounts', { views: [{ state: 'frozen', ySplit: 4, xSplit: 3 }] })
      const headers = ['Warehouse', 'Name', 'Emp Code', 'Per Day', ...Array.from({ length: daysInMonth }, (_, i) => String(i + 1)), 'Month Total']
      addSheetHeader(ws, `DDW DAY AMOUNTS — ${monthLabel} · ${reportScope}`, `${generated} · Positive = earning · Negative = deduction`, headers.length)
      styleHeaderRow(ws.addRow(headers))

      for (const [i, { emp, salary: s, dayRates }] of payroll.entries()) {
        const perDay = s.perDay
        const dayAmts: (number | string)[] = []
        let monthTotal = 0
        for (let d = 1; d <= daysInMonth; d++) {
          const ds = `${year}-${String(month).padStart(2, '0')}-${String(d).padStart(2, '0')}`
          const rec = att.find(a => a.employee_id === emp.id && a.date === ds)
          const code = rec?.status ?? ''
          const rate = code ? dayRates.get(code) : 0
          if (rate == null) return reportFailure()
          const dayAmt = round2(rate)
          monthTotal += dayAmt
          dayAmts.push(code ? dayAmt : '')
        }
        const row = ws.addRow([warehouseNameOf(emp), emp.name, emp.emp_code, round2(perDay), ...dayAmts, round2(monthTotal)])
        styleDataRow(row, i % 2 === 1)
      }
      const dataEnd = ws.lastRow?.number ?? 5
      moneyCols(ws, [4, 4 + daysInMonth + 1], 5, dataEnd)
      autoWidth(ws, 5, 14)
      ws.getColumn(1).width = 16
      ws.getColumn(2).width = 22
      for (let d = 1; d <= daysInMonth; d++) ws.getColumn(4 + d).width = 7
    }

    // Safe filename fragment from warehouse
    const whFile = warehouseId
      ? `_${warehouseTitle.replace(/[^\w]+/g, '_').replace(/^_|_$/g, '').slice(0, 24)}`
      : '_All'

    if (needSettings) {
      const ws = wb.addWorksheet('Attendance Types', { views: [{ state: 'frozen', ySplit: 4 }] })
      const headers = ['Code', 'Label', 'Calc Type', 'Fixed Amount', 'Multiplier', 'Active']
      addSheetHeader(ws, 'ATTENDANCE TYPES', generated, headers.length)
      styleHeaderRow(ws.addRow(headers))
      ;(settings ?? []).forEach((s, i) => {
        const row = ws.addRow([
          s.code, s.label, s.calc_type,
          s.fixed_amount ?? 0, s.multiplier ?? 1,
          s.is_active ? 'Yes' : 'No',
        ])
        styleDataRow(row, i % 2 === 1)
      })
      moneyCols(ws, [4], 5, ws.lastRow?.number ?? 5)
      centerCols(ws, [1, 3, 5, 6], 5, ws.lastRow?.number ?? 5)
      autoWidth(ws, 10, 22)
    }

    if (!wb.worksheets.length) {
      return reply.code(400).send({
        error: `Report type "${type}" not available. Try salary, attendance, advances, amounts, settings, full, or bank.`,
      })
    }

    const buf = await workbookBuffer(wb)
    const filename = `DDW_${type}_${monthLabel.replace(/\s+/g, '_')}${whFile}.xlsx`
    return sendWorkbook(reply, buf, filename)
  })
}
