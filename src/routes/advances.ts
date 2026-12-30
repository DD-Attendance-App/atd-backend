import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import { getDb } from '../db/supabase.js'
import { applyAdminCompanyEq, assertEmployeeWarehouseAccess } from '../lib/warehouse-scope.js'
import {
  advanceCreateFingerprint,
  CLIENT_UPDATE_REQUIRED_BODY,
  createAdvancePaymentIdempotent,
  listRecoverablePayrollOperations,
  lookupPayrollAdvanceOperations,
  payrollOperationHttpError,
} from '../lib/payroll-operations.js'
import { requireOperationKey } from '../lib/expense-operations.js'
import { payrollWriteHttpError } from '../lib/payroll-conflict.js'
import { loadPayrollMonthRow } from '../services/payroll-guard.js'
import { adminActor, writeAuditLog } from '../services/audit-log.js'

export const advanceRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('preHandler', app.authenticateAdmin)

  app.get('/api/admin/advances', {
    preHandler: [app.requirePermission('salary:view')],
  }, async (req, reply) => {
    const q = req.query as { employee_id?: string; month?: string; year?: string }
    if (q.employee_id) {
      const access = await assertEmployeeWarehouseAccess(req, reply, q.employee_id)
      if (!access.ok) return
    }

    let query = getDb().from('advance_payments').select('*').order('date', { ascending: false })
    if (req.admin!.company_id) query = query.eq('company_id', req.admin!.company_id)
    else if (!req.admin!.is_super_admin) return reply.code(403).send({ error: 'Select a company first.' })
    if (q.employee_id) query = query.eq('employee_id', q.employee_id)
    if (q.month) query = query.eq('deduct_month', Number(q.month))
    if (q.year) query = query.eq('deduct_year', Number(q.year))
    const { data, error } = await query
    if (error) throw error

    // When listing without employee_id, filter to allowed company + warehouses
    if (!q.employee_id && !req.admin!.is_super_admin) {
      const admin = req.admin!
      const ids = admin.warehouse_ids
      if (ids.length === 0) return reply.code(403).send({ error: 'No warehouse assigned' })
      let empQ = applyAdminCompanyEq(getDb().from('employees').select('id').in('warehouse_id', ids), admin)
      const { data: emps, error: empErr } = await empQ
      if (empErr && /column .*company_id/i.test(empErr.message)) {
        const retry = await getDb().from('employees').select('id').in('warehouse_id', ids)
        const allowed = new Set((retry.data ?? []).map((e: { id: string }) => e.id))
        return { advances: (data ?? []).filter(a => allowed.has(a.employee_id)) }
      }
      const allowed = new Set((emps ?? []).map((e: { id: string }) => e.id))
      return { advances: (data ?? []).filter(a => allowed.has(a.employee_id)) }
    }

    return { advances: data ?? [] }
  })

  app.get('/api/admin/advances/operations', {
    preHandler: [app.requirePermission('salary:view')],
  }, async (req, reply) => {
    const q = req.query as { employee_id?: string; fingerprint?: string }
    if (!q.employee_id) return reply.code(400).send({ error: 'Employee is required.' })
    const access = await assertEmployeeWarehouseAccess(req, reply, q.employee_id)
    if (!access.ok) return
    const companyId = req.admin!.company_id
    if (!companyId) return reply.code(403).send({ error: 'Company access required' })

    const listed = q.fingerprint
      ? await lookupPayrollAdvanceOperations(companyId, q.employee_id, q.fingerprint)
      : await listRecoverablePayrollOperations(companyId, q.employee_id)
    if (listed.error) {
      const mapped = payrollOperationHttpError(listed.error)
      if (mapped) return reply.code(mapped.status).send(mapped.body)
      return reply.code(500).send({ error: listed.error.message })
    }
    return { operations: listed.data ?? [] }
  })

  app.post('/api/admin/advances', {
    preHandler: [app.requirePermission('salary:edit')],
  }, async (req, reply) => {
    const raw = req.body as Record<string, unknown>
    if (!raw?.operation_key) {
      return reply.code(400).send(CLIENT_UPDATE_REQUIRED_BODY)
    }
    const schema = z.object({
      employee_id: z.string().uuid(),
      amount: z.number().positive(),
      date: z.string().optional(),
      description: z.string().optional().nullable(),
      deduct_month: z.number().int().min(1).max(12),
      deduct_year: z.number().int().min(2000),
      operation_key: z.string().uuid(),
    })
    const parsed = schema.safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: 'Check the submitted values.' })

    const access = await assertEmployeeWarehouseAccess(req, reply, parsed.data.employee_id)
    if (!access.ok) return
    const companyId = req.admin!.company_id
    if (!companyId || access.company_id !== companyId) return reply.code(403).send({ error: 'Company access required' })

    const locked = await loadPayrollMonthRow(
      companyId,
      parsed.data.employee_id,
      parsed.data.deduct_month,
      parsed.data.deduct_year,
    )
    if (locked?.is_finalized) {
      return reply.code(409).send({ error: 'Finalized payroll cannot be changed. Reopen the month first.' })
    }

    let data: Record<string, unknown>
    try {
      const date = parsed.data.date ?? new Date().toISOString().slice(0, 10)
      const operationKey = requireOperationKey(parsed.data.operation_key)
      const fingerprint = advanceCreateFingerprint({
        employee_id: parsed.data.employee_id,
        amount: parsed.data.amount,
        date,
        description: parsed.data.description,
        deduct_month: parsed.data.deduct_month,
        deduct_year: parsed.data.deduct_year,
      })
      data = await createAdvancePaymentIdempotent({
        companyId,
        operationKey,
        fingerprint,
        employeeId: parsed.data.employee_id,
        amount: parsed.data.amount,
        date,
        description: parsed.data.description,
        deductMonth: parsed.data.deduct_month,
        deductYear: parsed.data.deduct_year,
      })
    } catch (error) {
      const statusCode = (error as { statusCode?: number }).statusCode
      const message = error instanceof Error ? error.message : 'Advance could not be saved'
      if (statusCode) return reply.code(statusCode).send({ error: message })
      const mapped = payrollOperationHttpError(error as { message?: string })
      if (mapped) return reply.code(mapped.status).send(mapped.body)
      const legacy = payrollWriteHttpError(error as { message?: string })
      if (legacy) return reply.code(legacy.status).send(legacy.body)
      return reply.code(400).send({ error: message })
    }
    const actor = adminActor(req)
    await writeAuditLog({
      companyId,
      category: 'salary_payment',
      action: 'advance_create',
      entityType: 'advance_payment',
      entityId: String(data.id),
      ...actor,
      newValues: { amount: parsed.data.amount, deduct_month: parsed.data.deduct_month, deduct_year: parsed.data.deduct_year },
      metadata: { employee_id: parsed.data.employee_id },
    }).catch(() => undefined)
    return { advance: data }
  })

  app.delete('/api/admin/advances/:id', {
    preHandler: [app.requirePermission('salary:edit')],
  }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const { data: adv } = await getDb()
      .from('advance_payments')
      .select('id, employee_id, deduct_month, deduct_year, company_id')
      .eq('id', id)
      .maybeSingle()
    if (!adv) return reply.code(404).send({ error: 'Not found' })
    const access = await assertEmployeeWarehouseAccess(req, reply, adv.employee_id)
    if (!access.ok) return
    const companyId = req.admin!.company_id
    if (companyId && adv.company_id && adv.company_id !== companyId) {
      return reply.code(403).send({ error: 'Company access required' })
    }
    if (adv.deduct_month && adv.deduct_year && companyId) {
      const locked = await loadPayrollMonthRow(
        companyId,
        adv.employee_id,
        Number(adv.deduct_month),
        Number(adv.deduct_year),
      )
      if (locked?.is_finalized) {
        return reply.code(409).send({ error: 'Finalized payroll cannot be changed. Reopen the month first.' })
      }
    }

    const { error } = await getDb().from('advance_payments').delete().eq('id', id)
    if (error) {
      const mapped = payrollWriteHttpError(error)
      if (mapped) return reply.code(mapped.status).send(mapped.body)
      return reply.code(400).send({ error: error.message })
    }
    const actor = adminActor(req)
    await writeAuditLog({
      companyId: companyId ?? adv.company_id,
      category: 'salary_payment',
      action: 'advance_delete',
      entityType: 'advance_payment',
      entityId: id,
      ...actor,
      metadata: { employee_id: adv.employee_id },
    }).catch(() => undefined)
    return { ok: true }
  })
}
