import ExcelJS from 'exceljs'
import { getDb } from '../db/supabase.js'
import { hashPin, isValidPinFormat } from '../lib/pin.js'
import { loadCompanySalaryWorkingDays } from './salary.js'

export type ImportRow = {
  row: number
  emp_code: string
  name: string
  phone: string | null
  monthly_salary: number
  joining_date: string
  warehouse_code: string | null
  pin: string | null
  exit_date: string | null
  last_working_day: string | null
}

export type ImportPreviewRow = ImportRow & {
  status: 'ok' | 'duplicate' | 'error'
  message: string | null
  existing_id: string | null
}

const HEADERS = ['emp_code', 'name', 'phone', 'monthly_salary', 'joining_date', 'warehouse_code', 'pin', 'exit_date', 'last_working_day']

export async function buildEmployeeImportTemplate(): Promise<Buffer> {
  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('Employees')
  ws.addRow(HEADERS)
  ws.getRow(1).font = { bold: true }
  ws.addRow(['E001', 'Sample Employee', '9999999999', 15000, '2024-01-01', 'WH1', '', '', ''])
  const buf = await wb.xlsx.writeBuffer()
  return Buffer.from(buf)
}

export async function parseEmployeeImportBuffer(buffer: Buffer): Promise<ImportRow[]> {
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(buffer as unknown as ExcelJS.Buffer)
  const ws = wb.worksheets[0]
  if (!ws) throw new Error('No worksheet found')
  const header = ws.getRow(1).values as (string | undefined)[]
  const idx = (name: string) => header.findIndex(h => String(h ?? '').toLowerCase() === name) 
  const cols = Object.fromEntries(HEADERS.map(h => [h, idx(h)])) as Record<string, number>
  if (cols.emp_code < 1 || cols.name < 1) throw new Error('Template must include emp_code and name columns')

  const out: ImportRow[] = []
  ws.eachRow((row, n) => {
    if (n === 1) return
    const cell = (c: number) => {
      const v = row.getCell(c).value
      if (v == null) return ''
      if (typeof v === 'object' && 'text' in (v as object)) return String((v as { text: string }).text)
      return String(v).trim()
    }
    const emp_code = cell(cols.emp_code)
    const name = cell(cols.name)
    if (!emp_code && !name) return
    const salaryRaw = cell(cols.monthly_salary)
    out.push({
      row: n,
      emp_code,
      name,
      phone: cell(cols.phone) || null,
      monthly_salary: salaryRaw ? Number(salaryRaw) : 0,
      joining_date: cell(cols.joining_date),
      warehouse_code: cell(cols.warehouse_code) || null,
      pin: cell(cols.pin) || null,
      exit_date: cell(cols.exit_date) || null,
      last_working_day: cell(cols.last_working_day) || null,
    })
  })
  return out
}

export async function previewEmployeeImport(companyId: string, rows: ImportRow[]): Promise<ImportPreviewRow[]> {
  const db = getDb()
  const { data: existing } = await db.from('employees').select('id, emp_code').eq('company_id', companyId)
  const byCode = new Map((existing ?? []).map(e => [String(e.emp_code).toUpperCase(), e.id as string]))
  const { data: wh } = await db.from('warehouses').select('id, code').eq('company_id', companyId)
  const whCodes = new Set((wh ?? []).map(w => String(w.code).toUpperCase()))

  const seen = new Set<string>()
  return rows.map(r => {
    const code = r.emp_code.toUpperCase()
    if (!r.emp_code || !r.name) {
      return { ...r, status: 'error' as const, message: 'emp_code and name are required', existing_id: null }
    }
    if (!r.joining_date || Number.isNaN(Date.parse(r.joining_date))) {
      return { ...r, status: 'error' as const, message: 'Invalid joining_date', existing_id: null }
    }
    if (r.monthly_salary < 0 || Number.isNaN(r.monthly_salary)) {
      return { ...r, status: 'error' as const, message: 'Invalid monthly_salary', existing_id: null }
    }
    if (r.warehouse_code && !whCodes.has(r.warehouse_code.toUpperCase())) {
      return { ...r, status: 'error' as const, message: `Unknown warehouse_code ${r.warehouse_code}`, existing_id: null }
    }
    if (r.pin && !isValidPinFormat(r.pin)) {
      return { ...r, status: 'error' as const, message: 'PIN must be 4–6 digits', existing_id: null }
    }
    if (seen.has(code)) {
      return { ...r, status: 'duplicate' as const, message: 'Duplicate emp_code in file', existing_id: byCode.get(code) ?? null }
    }
    seen.add(code)
    if (byCode.has(code)) {
      return { ...r, status: 'duplicate' as const, message: 'Employee code already exists', existing_id: byCode.get(code)! }
    }
    return { ...r, status: 'ok' as const, message: null, existing_id: null }
  })
}

export async function commitEmployeeImport(companyId: string, rows: ImportPreviewRow[]): Promise<{ inserted: number; skipped: number }> {
  const okRows = rows.filter(r => r.status === 'ok')
  if (!okRows.length) return { inserted: 0, skipped: rows.length }
  const db = getDb()
  const workingDays = await loadCompanySalaryWorkingDays(companyId)
  const { data: wh } = await db.from('warehouses').select('id, code').eq('company_id', companyId)
  const whMap = new Map((wh ?? []).map(w => [String(w.code).toUpperCase(), w.id as string]))
  const perDay = (sal: number) => Math.round((sal / workingDays) * 100) / 100

  let inserted = 0
  for (const r of okRows) {
    const whId = r.warehouse_code ? whMap.get(r.warehouse_code.toUpperCase()) ?? null : null
    const pinHash = r.pin ? await hashPin(r.pin) : null
    const { error } = await db.from('employees').insert({
      company_id: companyId,
      emp_code: r.emp_code,
      name: r.name,
      phone: r.phone,
      monthly_salary: r.monthly_salary,
      per_day_rate: perDay(r.monthly_salary),
      joining_date: r.joining_date,
      warehouse_id: whId,
      login_pin: pinHash,
      is_active: !r.exit_date,
      exit_date: r.exit_date,
      last_working_day: r.last_working_day ?? r.exit_date,
    })
    if (error) throw new Error(`Row ${r.row}: ${error.message}`)
    inserted += 1
  }
  return { inserted, skipped: rows.length - inserted }
}