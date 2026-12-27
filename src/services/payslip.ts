import { getDb } from '../db/supabase.js'
import { loadCompanyBranding, fetchLogoBuffer } from '../lib/company-branding.js'
import { computeEmployeeSalary } from './salary.js'
import { buildPayslipSnapshot, type PayslipSnapshotV1 } from './payslip-snapshot.js'
import { renderPayslipPdf } from './payslip-pdf.js'

async function loadEmployeeMeta(companyId: string, empId: string) {
  const { data } = await getDb()
    .from('employees')
    .select('joining_date, exit_date, last_working_day, warehouses(code, name)')
    .eq('id', empId)
    .eq('company_id', companyId)
    .maybeSingle()
  const wh = data?.warehouses
  const warehouse = Array.isArray(wh) ? wh[0] : wh
  const label = warehouse
    ? `${(warehouse as { code: string }).code} — ${(warehouse as { name: string }).name}`
    : null
  return {
    joining_date: data?.joining_date ?? null,
    exit_date: (data?.exit_date as string | null) ?? null,
    last_working_day: (data?.last_working_day as string | null) ?? null,
    warehouse_label: label,
  }
}

async function loadAdvances(companyId: string, empId: string, month: number, year: number) {
  const { data } = await getDb()
    .from('advance_payments')
    .select('date, amount, description')
    .eq('company_id', companyId)
    .eq('employee_id', empId)
    .eq('deduct_month', month)
    .eq('deduct_year', year)
  return data ?? []
}

export async function resolvePayslipSnapshot(opts: {
  companyId: string
  employeeId: string
  month: number
  year: number
  allowDraft?: boolean
}): Promise<{ snap: PayslipSnapshotV1; logo: Buffer | null; finalized: boolean }> {
  const { data: saved } = await getDb()
    .from('monthly_salary')
    .select('is_finalized, payslip_snapshot, payslip_finalized_at')
    .eq('company_id', opts.companyId)
    .eq('employee_id', opts.employeeId)
    .eq('month', opts.month)
    .eq('year', opts.year)
    .maybeSingle()

  const branding = await loadCompanyBranding(opts.companyId)
  if (!branding) throw new Error('Company not found')

  if (saved?.is_finalized) {
    const logo = await fetchLogoBuffer(opts.companyId, branding.logo_storage_path)
    if (saved.payslip_snapshot) {
      const snap = saved.payslip_snapshot as PayslipSnapshotV1
      return { snap: { ...snap, is_official: true }, logo, finalized: true }
    }
    const salary = await computeEmployeeSalary({
      employeeId: opts.employeeId,
      companyId: opts.companyId,
      month: opts.month,
      year: opts.year,
      includeDayAmounts: true,
    })
    const meta = await loadEmployeeMeta(opts.companyId, opts.employeeId)
    const advances = await loadAdvances(opts.companyId, opts.employeeId, opts.month, opts.year)
    const snap = buildPayslipSnapshot({
      salary,
      branding,
      employeeMeta: meta,
      advances,
      isOfficial: true,
      frozenAt: (saved.payslip_finalized_at as string | null) ?? new Date().toISOString(),
    })
    return { snap, logo, finalized: true }
  }

  if (!opts.allowDraft) {
    throw new Error('Official payslip is available only after payroll is finalized for this month.')
  }

  const salary = await computeEmployeeSalary({
    employeeId: opts.employeeId,
    companyId: opts.companyId,
    month: opts.month,
    year: opts.year,
    includeDayAmounts: true,
  })
  const meta = await loadEmployeeMeta(opts.companyId, opts.employeeId)
  const advances = await loadAdvances(opts.companyId, opts.employeeId, opts.month, opts.year)
  const snap = buildPayslipSnapshot({
    salary,
    branding,
    employeeMeta: meta,
    advances,
    isOfficial: false,
  })
  const logo = await fetchLogoBuffer(opts.companyId, branding.logo_storage_path)
  return { snap, logo, finalized: false }
}

export async function buildPayslipPdfForEmployee(opts: {
  companyId: string
  employeeId: string
  month: number
  year: number
  allowDraft?: boolean
}): Promise<{ buffer: Buffer; filename: string; finalized: boolean }> {
  const { snap, logo, finalized } = await resolvePayslipSnapshot(opts)
  const buffer = await renderPayslipPdf(snap, logo)
  const slug = snap.employee.emp_code.replace(/[^\w-]+/g, '_')
  const tag = finalized ? 'payslip' : 'payslip-draft'
  const filename = `${tag}_${slug}_${opts.year}-${String(opts.month).padStart(2, '0')}.pdf`
  return { buffer, filename, finalized }
}

export async function persistPayslipSnapshotOnFinalize(opts: {
  companyId: string
  employeeId: string
  month: number
  year: number
  salary: Awaited<ReturnType<typeof computeEmployeeSalary>>
}): Promise<PayslipSnapshotV1> {
  const branding = await loadCompanyBranding(opts.companyId)
  if (!branding) throw new Error('Company not found')
  const meta = await loadEmployeeMeta(opts.companyId, opts.employeeId)
  const advances = await loadAdvances(opts.companyId, opts.employeeId, opts.month, opts.year)
  const frozenAt = new Date().toISOString()
  const snap = buildPayslipSnapshot({
    salary: opts.salary,
    branding,
    employeeMeta: meta,
    advances,
    isOfficial: true,
    frozenAt,
  })
  await getDb()
    .from('monthly_salary')
    .update({ payslip_snapshot: snap, payslip_finalized_at: frozenAt })
    .eq('company_id', opts.companyId)
    .eq('employee_id', opts.employeeId)
    .eq('month', opts.month)
    .eq('year', opts.year)
  return snap
}

export async function clearPayslipSnapshot(companyId: string, employeeId: string, month: number, year: number) {
  await getDb()
    .from('monthly_salary')
    .update({ payslip_snapshot: null, payslip_finalized_at: null })
    .eq('company_id', companyId)
    .eq('employee_id', employeeId)
    .eq('month', month)
    .eq('year', year)
}