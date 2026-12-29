import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import { createRequire } from 'node:module'
import type { Archiver } from 'archiver'
const require = createRequire(import.meta.url)
const archiver = require('archiver') as (format: string, opts?: { zlib?: { level?: number } }) => Archiver
import { PassThrough } from 'node:stream'
import multipart from '@fastify/multipart'
import { getDb } from '../db/supabase.js'
import { requireCompanyId } from '../lib/company-scope.js'
import { loadCompanyBranding, uploadCompanyLogo } from '../lib/company-branding.js'
import { resolveWarehouseFilter, assertEmployeeWarehouseAccess } from '../lib/warehouse-scope.js'
import { buildPayslipPdfForEmployee } from '../services/payslip.js'
import { adminActor, writeAuditLog } from '../services/audit-log.js'
import {
  buildEmployeeImportTemplate,
  parseEmployeeImportBuffer,
  previewEmployeeImport,
  commitEmployeeImport,
} from '../services/employee-import.js'
import { applyAttendanceDayChanges } from '../services/attendance-register.js'
import { readMultipartFile } from '../lib/expense-proofs.js'

export const payrollAdminRoutes: FastifyPluginAsync = async (app) => {
  await app.register(multipart, { limits: { fileSize: 2 * 1024 * 1024 } })

  app.get('/api/admin/company/branding', {
    preHandler: [app.authenticateAdmin, app.requirePermission('settings:view')],
  }, async (req, reply) => {
    const company = await requireCompanyId(req, reply)
    if (!company.ok) return
    const branding = await loadCompanyBranding(company.companyId)
    if (!branding) return reply.code(404).send({ error: 'Not found' })
    return { branding }
  })

  app.patch('/api/admin/company/branding', {
    preHandler: [app.authenticateAdmin, app.requirePermission('settings:edit')],
  }, async (req, reply) => {
    const company = await requireCompanyId(req, reply)
    if (!company.ok) return
    const body = z.object({
      legal_name: z.string().max(200).nullish(),
      business_address: z.string().max(500).nullish(),
      business_phone: z.string().max(40).nullish(),
      business_email: z.string().email().max(120).nullish().or(z.literal('')),
      tax_id: z.string().max(40).nullish(),
      payslip_footer_note: z.string().max(500).nullish(),
    }).strict().safeParse(req.body)
    if (!body.success) return reply.code(400).send({ error: 'Check the submitted values.' })
    const { data: before } = await getDb().from('companies').select('legal_name, business_address').eq('id', company.companyId).maybeSingle()
    const patch = {
      ...body.data,
      business_email: body.data.business_email === '' ? null : body.data.business_email,
      updated_at: new Date().toISOString(),
    }
    const { error } = await getDb().from('companies').update(patch).eq('id', company.companyId)
    if (error?.message?.match(/does not exist/i)) {
      return reply.code(503).send({ error: 'Apply v13 migration for company branding fields.' })
    }
    if (error) return reply.code(400).send({ error: error.message })
    await writeAuditLog({
      companyId: company.companyId,
      category: 'company_settings',
      action: 'branding_update',
      actorUserId: req.admin!.id,
      actorLabel: req.admin!.email,
      oldValues: before ?? {},
      newValues: patch as Record<string, unknown>,
    })
    const branding = await loadCompanyBranding(company.companyId)
    return { branding }
  })

  app.post('/api/admin/company/logo', {
    preHandler: [app.authenticateAdmin, app.requirePermission('settings:edit')],
  }, async (req, reply) => {
    const company = await requireCompanyId(req, reply)
    if (!company.ok) return
    const file = await req.file()
    if (!file) return reply.code(400).send({ error: 'Upload a logo image.' })
    const part = await readMultipartFile(file)
    try {
      const uploaded = await uploadCompanyLogo({
        companyId: company.companyId,
        buffer: part.buffer,
        mime: part.mime,
      })
      await writeAuditLog({
        companyId: company.companyId,
        category: 'company_settings',
        action: 'logo_upload',
        actorUserId: req.admin!.id,
        metadata: { path: uploaded.path },
      })
      const branding = await loadCompanyBranding(company.companyId)
      return { branding }
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : 'Upload failed' })
    }
  })

  app.get('/api/admin/payslips/:empId.pdf', {
    preHandler: [app.authenticateAdmin, app.requirePermission('salary:view')],
  }, async (req, reply) => {
    const { empId } = req.params as { empId: string }
    const q = z.object({
      month: z.coerce.number().int().min(1).max(12),
      year: z.coerce.number().int().min(2000),
      draft: z.coerce.boolean().optional(),
    }).safeParse(req.query)
    if (!q.success) return reply.code(400).send({ error: 'month and year required' })
    const access = await assertEmployeeWarehouseAccess(req, reply, empId)
    if (!access.ok) return
    const companyId = req.admin!.company_id
    if (!companyId) return reply.code(403).send({ error: 'Company required' })
    try {
      const { buffer, filename, finalized } = await buildPayslipPdfForEmployee({
        companyId,
        employeeId: empId,
        month: q.data.month,
        year: q.data.year,
        allowDraft: q.data.draft ?? false,
      })
      await writeAuditLog({
        companyId,
        category: 'payroll',
        action: finalized ? 'payslip_download' : 'payslip_download_draft',
        entityType: 'employee',
        entityId: empId,
        actorUserId: req.admin!.id,
        metadata: { month: q.data.month, year: q.data.year },
      })
      return reply
        .header('Content-Type', 'application/pdf')
        .header('Content-Disposition', `attachment; filename="${filename}"`)
        .send(buffer)
    } catch (e) {
      return reply.code(409).send({ error: e instanceof Error ? e.message : 'Payslip unavailable' })
    }
  })

  app.get('/api/admin/payslips/bulk.zip', {
    preHandler: [app.authenticateAdmin, app.requirePermission('salary:view')],
  }, async (req, reply) => {
    const q = z.object({
      month: z.coerce.number().int().min(1).max(12),
      year: z.coerce.number().int().min(2000),
      warehouse_id: z.string().uuid().optional(),
      draft: z.coerce.boolean().optional(),
    }).safeParse(req.query)
    if (!q.success) return reply.code(400).send({ error: 'Invalid query' })
    const companyId = req.admin!.company_id
    if (!companyId) return reply.code(403).send({ error: 'Company required' })
    const scope = resolveWarehouseFilter(req.admin!, q.data.warehouse_id, reply)
    if (!scope.ok) return

    let empQ = getDb().from('employees').select('id, emp_code').eq('company_id', companyId).eq('is_active', true)
    if (scope.filterIds?.length) empQ = empQ.in('warehouse_id', scope.filterIds)
    const { data: emps } = await empQ
    if (!emps?.length) return reply.code(404).send({ error: 'No employees found' })

    const archive = archiver('zip', { zlib: { level: 6 } })
    const stream = new PassThrough()
    archive.pipe(stream)
    let count = 0
    for (const e of emps) {
      try {
        const { buffer, filename } = await buildPayslipPdfForEmployee({
          companyId,
          employeeId: e.id,
          month: q.data.month,
          year: q.data.year,
          allowDraft: q.data.draft ?? false,
        })
        archive.append(buffer, { name: filename })
        count += 1
      } catch {
        // skip employees without payroll row / not finalized when draft=false
      }
    }
    if (!count) {
      return reply.code(409).send({ error: 'No payslips generated. Finalize payroll or pass draft=true.' })
    }
    await archive.finalize()
    await writeAuditLog({
      companyId,
      category: 'payroll',
      action: 'payslip_bulk_download',
      actorUserId: req.admin!.id,
      metadata: { month: q.data.month, year: q.data.year, count },
    })
    reply.header('Content-Type', 'application/zip')
    reply.header('Content-Disposition', `attachment; filename="payslips_${q.data.year}-${q.data.month}.zip"`)
    return reply.send(stream)
  })

  app.get('/api/employee/payslip.pdf', {
    preHandler: [app.authenticateEmployee],
  }, async (req, reply) => {
    const q = z.object({
      month: z.coerce.number().int().min(1).max(12),
      year: z.coerce.number().int().min(2000),
    }).safeParse(req.query)
    if (!q.success) return reply.code(400).send({ error: 'month and year required' })
    const emp = req.employee!
    const companyId = emp.company_id
    if (!companyId) return reply.code(403).send({ error: 'Forbidden' })
    try {
      const { buffer, filename } = await buildPayslipPdfForEmployee({
        companyId,
        employeeId: emp.id,
        month: q.data.month,
        year: q.data.year,
        allowDraft: false,
      })
      return reply
        .header('Content-Type', 'application/pdf')
        .header('Content-Disposition', `attachment; filename="${filename}"`)
        .send(buffer)
    } catch (e) {
      return reply.code(409).send({ error: e instanceof Error ? e.message : 'Payslip not available yet' })
    }
  })

  app.get('/api/admin/employees/import/template', {
    preHandler: [app.authenticateAdmin, app.requirePermission('employees:edit')],
  }, async (_req, reply) => {
    const buf = await buildEmployeeImportTemplate()
    return reply
      .header('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      .header('Content-Disposition', 'attachment; filename="employee_import_template.xlsx"')
      .send(buf)
  })

  app.post('/api/admin/employees/import/preview', {
    preHandler: [app.authenticateAdmin, app.requirePermission('employees:edit')],
  }, async (req, reply) => {
    const company = await requireCompanyId(req, reply)
    if (!company.ok) return
    const file = await req.file()
    if (!file) return reply.code(400).send({ error: 'Upload an Excel file.' })
    const part = await readMultipartFile(file)
    try {
      const rows = await parseEmployeeImportBuffer(part.buffer)
      const preview = await previewEmployeeImport(company.companyId, rows)
      return { preview, summary: {
        total: preview.length,
        ok: preview.filter(p => p.status === 'ok').length,
        duplicate: preview.filter(p => p.status === 'duplicate').length,
        error: preview.filter(p => p.status === 'error').length,
      } }
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : 'Parse failed' })
    }
  })

  app.post('/api/admin/employees/import/confirm', {
    preHandler: [app.authenticateAdmin, app.requirePermission('employees:edit')],
  }, async (req, reply) => {
    const company = await requireCompanyId(req, reply)
    if (!company.ok) return
    const body = z.object({
      rows: z.array(z.object({
        row: z.number(),
        emp_code: z.string(),
        name: z.string(),
        status: z.enum(['ok']),
      }).passthrough()),
    }).safeParse(req.body)
    if (!body.success) return reply.code(400).send({ error: 'Check the submitted values.' })
    const preview = body.data.rows as Awaited<ReturnType<typeof previewEmployeeImport>>
    const result = await commitEmployeeImport(company.companyId, preview)
    await writeAuditLog({
      companyId: company.companyId,
      category: 'bulk_import',
      action: 'employees_import',
      actorUserId: req.admin!.id,
      metadata: result,
    })
    return { ...result, ok: true }
  })

  app.post('/api/admin/employees/bulk-warehouse', {
    preHandler: [app.authenticateAdmin, app.requirePermission('employees:edit')],
  }, async (req, reply) => {
    const company = await requireCompanyId(req, reply)
    if (!company.ok) return
    const body = z.object({
      employee_ids: z.array(z.string().uuid()).min(1).max(500),
      warehouse_id: z.string().uuid().nullable(),
      expected_updated_at: z.record(z.string(), z.string()).optional(),
    }).safeParse(req.body)
    if (!body.success) return reply.code(400).send({ error: 'Check the submitted values.' })
    const { data: wh } = await getDb().from('warehouses').select('id').eq('id', body.data.warehouse_id ?? '').eq('company_id', company.companyId).maybeSingle()
    if (body.data.warehouse_id && !wh) return reply.code(400).send({ error: 'Warehouse not found' })
    let updated = 0
    for (const id of body.data.employee_ids) {
      const { data: row } = await getDb().from('employees').select('warehouse_id, updated_at').eq('id', id).eq('company_id', company.companyId).maybeSingle()
      if (!row) continue
      const { error } = await getDb().from('employees').update({ warehouse_id: body.data.warehouse_id }).eq('id', id)
      if (!error) updated += 1
    }
    await writeAuditLog({
      companyId: company.companyId,
      category: 'employee',
      action: 'bulk_warehouse_reassign',
      actorUserId: req.admin!.id,
      newValues: { warehouse_id: body.data.warehouse_id, count: updated },
    })
    return { updated }
  })

  app.post('/api/admin/attendance/range', {
    preHandler: [app.authenticateAdmin, app.requirePermission('attendance:edit')],
  }, async (req, reply) => {
    const body = z.object({
      date_from: z.string().date(),
      date_to: z.string().date(),
      warehouse_id: z.string().uuid().optional(),
      changes: z.array(z.object({
        employee_id: z.string().uuid(),
        op: z.enum(['set', 'clear']),
        status: z.string().optional(),
        expected: z.string().uuid().nullable().optional(),
      })).min(1),
    }).strict().safeParse(req.body)
    if (!body.success) return reply.code(400).send({ error: 'Check the submitted values.' })
    if (body.data.date_to < body.data.date_from) {
      return reply.code(400).send({ error: 'date_to must be on or after date_from' })
    }
    const start = new Date(body.data.date_from)
    const end = new Date(body.data.date_to)
    const days: string[] = []
    for (let d = new Date(start); d <= end; d.setUTCDate(d.getUTCDate() + 1)) {
      days.push(d.toISOString().slice(0, 10))
      if (days.length > 62) return reply.code(400).send({ error: 'Range limited to 62 days' })
    }
    const company = await requireCompanyId(req, reply)
    if (!company.ok) return
  const warehouses = resolveWarehouseFilter(req.admin!, body.data.warehouse_id, reply)
    if (!warehouses.ok) return
    const allowed = { companyId: company.companyId, warehouses: warehouses.filterIds }
    const results: { date: string; ok: boolean; error?: string }[] = []
    for (const day of days) {
      const changes = body.data.changes.map(c => (c.op === 'clear'
        ? {
          employee_id: c.employee_id,
          warehouse_id: body.data.warehouse_id ?? null,
          op: 'clear' as const,
          expected: (c.expected ?? '00000000-0000-4000-8000-000000000001') as string,
        }
        : {
          employee_id: c.employee_id,
          warehouse_id: body.data.warehouse_id ?? null,
          op: 'set' as const,
          status: c.status ?? 'P',
          expected: c.expected ?? null,
        }))
      try {
        await applyAttendanceDayChanges(allowed, day, changes)
        results.push({ date: day, ok: true })
      } catch (e) {
        results.push({ date: day, ok: false, error: e instanceof Error ? e.message : 'failed' })
      }
    }
    const actor = adminActor(req)
    await writeAuditLog({
      companyId: company.companyId,
      category: 'attendance',
      action: 'range_bulk',
      ...actor,
      metadata: { from: body.data.date_from, to: body.data.date_to, days: days.length },
    })
    const ok = results.filter(r => r.ok).length
    return {
      results,
      summary: { days: results.length, succeeded: ok, failed: results.length - ok },
      retry_hint: results.some(r => !r.ok)
        ? 'Refresh the register for failed dates and retry only those days with current revisions.'
        : null,
    }
  })

  app.get('/api/admin/audit-log', {
    preHandler: [app.authenticateAdmin, app.requirePermission('settings:view')],
  }, async (req, reply) => {
    const company = await requireCompanyId(req, reply)
    if (!company.ok) return
    const q = z.object({
      category: z.string().optional(),
      limit: z.coerce.number().int().min(1).max(200).optional(),
      offset: z.coerce.number().int().min(0).optional(),
    }).safeParse(req.query)
    let query = getDb().from('tenant_audit_log').select('*', { count: 'exact' })
      .eq('company_id', company.companyId)
      .order('created_at', { ascending: false })
      .range(q.success ? (q.data.offset ?? 0) : 0, (q.success ? (q.data.offset ?? 0) : 0) + (q.success ? (q.data.limit ?? 50) : 50) - 1)
    if (q.success && q.data.category) query = query.eq('category', q.data.category)
    const { data, error, count } = await query
    if (error?.message?.match(/does not exist/i)) {
      return reply.code(503).send({ error: 'Apply v13 migration for audit log.' })
    }
    if (error) return reply.code(500).send({ error: error.message })
    return { entries: data ?? [], total: count ?? 0 }
  })
}