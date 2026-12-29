import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import { getDb } from '../db/supabase.js'
import { loadCompanySalaryWorkingDays } from '../services/salary.js'
import { hashPin, isValidPinFormat, normalizePinInput } from '../lib/pin.js'
import { applyEmployeeChangeAndRevoke } from '../lib/employee-session.js'
import { assertEmployeeWarehouseAccess, assertWarehouseAccess, resolveWarehouseFilter } from '../lib/warehouse-scope.js'
import { adminActor, writeAuditLog } from '../services/audit-log.js'

const ARCHIVE_REASONS = ['long_leave', 'exited', 'archived'] as const
type ArchiveReason = (typeof ARCHIVE_REASONS)[number]

const upsertSchema = z.object({
  name: z.string().min(1),
  emp_code: z.string().min(1).max(32),
  phone: z.string().optional().nullable(),
  monthly_salary: z.number().nonnegative(),
  joining_date: z.string().min(8),
  exit_date: z.string().min(8).optional().nullable(),
  last_working_day: z.string().min(8).optional().nullable(),
  is_active: z.boolean().optional(),
  pin: z.union([z.string(), z.number()]).optional().nullable(),
  warehouse_id: z.string().uuid().optional().nullable(),
})

const archiveSchema = z.object({
  reason: z.enum(ARCHIVE_REASONS).default('archived'),
})

const EMP_SELECT = 'id, emp_code, name, phone, monthly_salary, per_day_rate, joining_date, exit_date, last_working_day, is_active, archive_reason, archived_at, login_pin, warehouse_id, warehouses(id, code, name)'
const ARCHIVE_SELECT = 'id, emp_code, name, joining_date, archive_reason, archived_at, warehouse_id, warehouses(id, code, name)'

function publicEmployee(row: Record<string, unknown>) {
  const { login_pin: _, ...rest } = row
  const wh = rest.warehouses
  const warehouse = Array.isArray(wh) ? wh[0] : wh
  return {
    ...rest,
    warehouses: undefined,
    warehouse: warehouse ?? null,
    has_pin: Boolean(row.login_pin),
  }
}

function leanArchived(row: Record<string, unknown>) {
  const wh = row.warehouses
  const warehouse = Array.isArray(wh) ? wh[0] : wh
  return {
    id: row.id,
    emp_code: row.emp_code,
    name: row.name,
    joining_date: row.joining_date,
    archive_reason: (row.archive_reason as ArchiveReason | null) ?? 'archived',
    archived_at: row.archived_at ?? null,
    warehouse: warehouse
      ? { id: (warehouse as { id: string }).id, code: (warehouse as { code: string }).code, name: (warehouse as { name: string }).name }
      : null,
  }
}

function missingArchiveColumn(message: string) {
  return /archive_reason|archived_at|column .* does not exist/i.test(message)
}

export const employeeRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('preHandler', app.authenticateAdmin)

  app.get('/api/admin/employees', {
    preHandler: [app.requirePermission('employees:view')],
  }, async (req, reply) => {
    const q = req.query as { warehouse_id?: string; status?: string }
    const scope = resolveWarehouseFilter(req.admin!, q.warehouse_id, reply)
    if (!scope.ok) return

    const inactive = q.status === 'inactive' || q.status === 'archived'
    const select = inactive ? ARCHIVE_SELECT : EMP_SELECT
    const legacySelect = 'id, emp_code, name, phone, monthly_salary, per_day_rate, joining_date, is_active, login_pin, warehouse_id, warehouses(id, code, name)'

    const applyScope = <T extends { eq: Function; in: Function }>(query: T) => {
      let q = query
      if (req.admin?.company_id && !req.admin.is_super_admin) {
        q = q.eq('company_id', req.admin.company_id) as T
      }
      if (scope.filterIds?.length === 1) return q.eq('warehouse_id', scope.filterIds[0])
      if (scope.filterIds && scope.filterIds.length > 1) return q.in('warehouse_id', scope.filterIds)
      return q
    }

    let query = applyScope(
      getDb()
        .from('employees')
        .select(select)
        .eq('is_active', !inactive)
        .order(inactive ? 'archived_at' : 'emp_code', { ascending: !inactive }),
    )

    let { data, error } = await query
    if (error && missingArchiveColumn(error.message)) {
      if (inactive) {
        return reply.code(400).send({
          error: 'Run migrations/v6-employee-archive.sql in Supabase (adds archive_reason / archived_at).',
        })
      }
      const fallback = await applyScope(
        getDb()
          .from('employees')
          .select(legacySelect)
          .eq('is_active', true)
          .order('emp_code'),
      )
      data = fallback.data
      error = fallback.error
    }
    if (error) throw error

    const rows = (data ?? []) as Record<string, unknown>[]
    if (inactive) {
      return { employees: rows.map(leanArchived) }
    }
    return { employees: rows.map(publicEmployee) }
  })

  app.post('/api/admin/employees', {
    preHandler: [app.requirePermission('employees:edit')],
  }, async (req, reply) => {
    const parsed = upsertSchema.safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: 'Check the submitted values.' })

    const body = parsed.data
    const pin = body.pin == null || String(body.pin).trim() === '' ? '' : normalizePinInput(body.pin)
    if (pin && !isValidPinFormat(pin)) {
      return reply.code(400).send({ error: 'PIN must be 4–6 digits' })
    }
    if (!assertWarehouseAccess(req, reply, body.warehouse_id ?? null)) return

    const divisor = req.admin?.company_id
      ? await loadCompanySalaryWorkingDays(req.admin.company_id)
      : 26
    const per_day_rate = Math.round((body.monthly_salary / divisor) * 100) / 100
    const row: Record<string, unknown> = {
      name: body.name,
      emp_code: body.emp_code.trim(),
      phone: body.phone ?? null,
      monthly_salary: body.monthly_salary,
      per_day_rate,
      joining_date: body.joining_date,
      is_active: body.is_active ?? true,
      archive_reason: null,
      archived_at: null,
      warehouse_id: body.warehouse_id ?? null,
    }
    if (req.admin?.company_id) row.company_id = req.admin.company_id
    if (pin) row.login_pin = await hashPin(pin)

    const { data, error } = await getDb()
      .from('employees')
      .insert(row)
      .select(EMP_SELECT)
      .single()

    if (error) {
      const msg = error.message || ''
      if (pin && /value too long|character varying/i.test(msg)) {
        return reply.code(400).send({
          error: 'PIN column is too small for hashed PIN. Run docs/schema/compat-legacy-db.sql in Supabase (ALTER login_pin TYPE TEXT), then retry.',
        })
      }
      if (missingArchiveColumn(msg)) {
        // Fallback insert without archive columns (pre-migration DBs)
        delete row.archive_reason
        delete row.archived_at
        const retry = await getDb().from('employees').insert(row).select(
          'id, emp_code, name, phone, monthly_salary, per_day_rate, joining_date, is_active, login_pin, warehouse_id, warehouses(id, code, name)',
        ).single()
        if (retry.error) return reply.code(400).send({ error: retry.error.message })
        const actor = adminActor(req)
        if (req.admin?.company_id) {
          await writeAuditLog({
            companyId: req.admin.company_id,
            category: 'employee',
            action: 'create',
            entityType: 'employee',
            entityId: (retry.data as { id: string }).id,
            ...actor,
            newValues: { emp_code: body.emp_code, name: body.name },
          }).catch(() => undefined)
        }
        return { employee: publicEmployee(retry.data as Record<string, unknown>) }
      }
      return reply.code(400).send({ error: msg })
    }
    const actor = adminActor(req)
    if (req.admin?.company_id) {
      await writeAuditLog({
        companyId: req.admin.company_id,
        category: 'employee',
        action: 'create',
        entityType: 'employee',
        entityId: data.id as string,
        ...actor,
        newValues: { emp_code: body.emp_code, name: body.name },
      }).catch(() => undefined)
    }
    return { employee: publicEmployee(data) }
  })

  app.get('/api/admin/employees/:id', {
    preHandler: [app.requirePermission('employees:view')],
  }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const access = await assertEmployeeWarehouseAccess(req, reply, id)
    if (!access.ok) return
    const { data, error } = await getDb()
      .from('employees')
      .select(EMP_SELECT)
      .eq('id', id)
      .maybeSingle()
    if (error) {
      if (missingArchiveColumn(error.message)) {
        const fallback = await getDb()
          .from('employees')
          .select('id, emp_code, name, phone, monthly_salary, per_day_rate, joining_date, is_active, login_pin, warehouse_id, warehouses(id, code, name)')
          .eq('id', id)
          .maybeSingle()
        if (fallback.error) return reply.code(500).send({ error: fallback.error.message })
        if (!fallback.data) return reply.code(404).send({ error: 'Not found' })
        return { employee: publicEmployee(fallback.data as Record<string, unknown>) }
      }
      return reply.code(500).send({ error: error.message })
    }
    if (!data) return reply.code(404).send({ error: 'Not found' })
    return { employee: publicEmployee(data as Record<string, unknown>) }
  })

  app.patch('/api/admin/employees/:id', {
    preHandler: [app.requirePermission('employees:edit')],
  }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const access = await assertEmployeeWarehouseAccess(req, reply, id)
    if (!access.ok) return
    const parsed = upsertSchema.partial().safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: 'Check the submitted values.' })

    const body = parsed.data
    const pin = body.pin == null || String(body.pin).trim() === '' ? '' : normalizePinInput(body.pin)
    if (pin && !isValidPinFormat(pin)) {
      return reply.code(400).send({ error: 'PIN must be 4–6 digits' })
    }
    if (body.warehouse_id !== undefined) {
      if (!assertWarehouseAccess(req, reply, body.warehouse_id ?? null)) return
    }

    const patch: Record<string, unknown> = { updated_at: new Date().toISOString() }
    if (body.name != null) patch.name = body.name
    if (body.emp_code != null) patch.emp_code = body.emp_code.trim()
    if (body.phone !== undefined) patch.phone = body.phone
    if (body.joining_date != null) patch.joining_date = body.joining_date
    if (body.exit_date !== undefined) patch.exit_date = body.exit_date
    if (body.last_working_day !== undefined) patch.last_working_day = body.last_working_day
    if (body.exit_date || body.last_working_day) {
      const end = body.last_working_day ?? body.exit_date
      const today = new Date().toISOString().slice(0, 10)
      if (end && end < today) patch.is_active = false
    }
    if (body.is_active != null) {
      patch.is_active = body.is_active
      if (body.is_active) {
        patch.archive_reason = null
        patch.archived_at = null
      }
    }
    if (body.warehouse_id !== undefined) patch.warehouse_id = body.warehouse_id
    if (body.monthly_salary != null) {
      const divisor = access.company_id
        ? await loadCompanySalaryWorkingDays(access.company_id)
        : 26
      patch.monthly_salary = body.monthly_salary
      patch.per_day_rate = Math.round((body.monthly_salary / divisor) * 100) / 100
    }
    if (pin) patch.login_pin = await hashPin(pin)

    const companyId = access.company_id
    const { data: before } = companyId
      ? await getDb().from('employees').select('name, emp_code, monthly_salary, warehouse_id, exit_date, last_working_day, is_active, joining_date')
        .eq('id', id).eq('company_id', companyId).maybeSingle()
      : { data: null }

    const revoke = Boolean(pin || body.is_active === false || body.is_active === true)
    const changed = await applyEmployeeChangeAndRevoke(id, companyId, patch, revoke)
    if (changed.error) {
      const msg = changed.error
      if (pin && /value too long|character varying/i.test(msg)) {
        return reply.code(400).send({
          error: 'PIN column is too small for hashed PIN. Run docs/schema/compat-legacy-db.sql in Supabase (ALTER login_pin TYPE TEXT), then retry.',
        })
      }
      if (changed.status === 404 || msg === 'Not found') return reply.code(404).send({ error: 'Not found' })
      if (/v24 migration/i.test(msg)) return reply.code(503).send({ error: msg })
      return reply.code(400).send({ error: msg })
    }
    const { data, error } = await getDb()
      .from('employees')
      .select(EMP_SELECT)
      .eq('id', id)
      .maybeSingle()
    if (error) return reply.code(400).send({ error: error.message })
    if (!data) return reply.code(404).send({ error: 'Not found' })
    const actor = adminActor(req)
    const auditNew = { ...patch }
    if (auditNew.login_pin) auditNew.login_pin = '[set]' as unknown as string
    await writeAuditLog({
      companyId: companyId ?? access.company_id ?? '',
      category: 'employee',
      action: 'update',
      entityType: 'employee',
      entityId: id,
      ...actor,
      oldValues: (before ?? {}) as Record<string, unknown>,
      newValues: auditNew as Record<string, unknown>,
    }).catch(() => undefined)
    return { employee: publicEmployee(data as Record<string, unknown>) }
  })

  /** Soft-archive: keeps joining / attendance / salary / payments. Clears PIN login. */
  app.post('/api/admin/employees/:id/archive', {
    preHandler: [app.requirePermission('employees:edit')],
  }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const access = await assertEmployeeWarehouseAccess(req, reply, id)
    if (!access.ok) return
    const parsed = archiveSchema.safeParse(req.body ?? {})
    if (!parsed.success) return reply.code(400).send({ error: 'Check the submitted values.' })

    const now = new Date().toISOString()
    // Keep login_pin as-is: legacy DBs often have NOT NULL on login_pin.
    // Employee auth already rejects is_active=false, so PIN cannot be used.
    const changed = await applyEmployeeChangeAndRevoke(id, access.company_id, {
      is_active: false,
      archive_reason: parsed.data.reason,
      archived_at: now,
    }, true)
    if (changed.error) {
      if (missingArchiveColumn(changed.error)) {
        return reply.code(400).send({
          error: 'Run migrations/v6-employee-archive.sql in Supabase first (archive_reason / archived_at).',
        })
      }
      if (changed.status === 404 || changed.error === 'Not found') return reply.code(404).send({ error: 'Not found' })
      if (/v24 migration/i.test(changed.error)) return reply.code(503).send({ error: changed.error })
      return reply.code(400).send({ error: changed.error })
    }
    const { data, error } = await getDb()
      .from('employees')
      .select(EMP_SELECT)
      .eq('id', id)
      .maybeSingle()
    if (error) return reply.code(400).send({ error: error.message })
    if (!data) return reply.code(404).send({ error: 'Not found' })
    const actor = adminActor(req)
    await writeAuditLog({
      companyId: access.company_id ?? '',
      category: 'employee',
      action: 'archive',
      entityType: 'employee',
      entityId: id,
      ...actor,
      metadata: { reason: parsed.data.reason },
    }).catch(() => undefined)
    return { employee: publicEmployee(data as Record<string, unknown>) }
  })

  /** Restore archived employee to active roster. */
  app.post('/api/admin/employees/:id/restore', {
    preHandler: [app.requirePermission('employees:edit')],
  }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const access = await assertEmployeeWarehouseAccess(req, reply, id)
    if (!access.ok) return

    const changed = await applyEmployeeChangeAndRevoke(id, access.company_id, {
      is_active: true,
      archive_reason: null,
      archived_at: null,
    }, true)
    if (changed.error) {
      if (missingArchiveColumn(changed.error)) {
        return reply.code(400).send({
          error: 'Run migrations/v6-employee-archive.sql in Supabase first (archive_reason / archived_at).',
        })
      }
      if (changed.status === 404 || changed.error === 'Not found') return reply.code(404).send({ error: 'Not found' })
      if (/v24 migration/i.test(changed.error)) return reply.code(503).send({ error: changed.error })
      return reply.code(400).send({ error: changed.error })
    }
    const { data, error } = await getDb()
      .from('employees')
      .select(EMP_SELECT)
      .eq('id', id)
      .maybeSingle()
    if (error) return reply.code(400).send({ error: error.message })
    if (!data) return reply.code(404).send({ error: 'Not found' })
    const actor = adminActor(req)
    await writeAuditLog({
      companyId: access.company_id ?? '',
      category: 'employee',
      action: 'restore',
      entityType: 'employee',
      entityId: id,
      ...actor,
    }).catch(() => undefined)
    return { employee: publicEmployee(data as Record<string, unknown>) }
  })

  app.put('/api/admin/employees/:id/overrides', {
    preHandler: [app.requirePermission('employees:edit')],
  }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const access = await assertEmployeeWarehouseAccess(req, reply, id)
    if (!access.ok) return
    const schema = z.object({
      overrides: z.array(z.object({
        type_code: z.string(),
        override_amount: z.number().nullable().optional(),
        override_multiplier: z.number().nullable().optional(),
      })),
    })
    const parsed = schema.safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: 'Check the submitted values.' })

    const db = getDb()
    await db.from('employee_type_overrides').delete().eq('employee_id', id)
    if (parsed.data.overrides.length) {
      const rows = parsed.data.overrides.map(o => ({
        employee_id: id,
        type_code: o.type_code,
        override_amount: o.override_amount ?? null,
        override_multiplier: o.override_multiplier ?? null,
      }))
      const { error } = await db.from('employee_type_overrides').insert(rows)
      if (error) return reply.code(400).send({ error: error.message })
    }
    const { data } = await db.from('employee_type_overrides').select('*').eq('employee_id', id)
    const actor = adminActor(req)
    await writeAuditLog({
      companyId: access.company_id ?? '',
      category: 'payroll',
      action: 'salary_type_overrides',
      entityType: 'employee',
      entityId: id,
      ...actor,
      newValues: { overrides: parsed.data.overrides },
    }).catch(() => undefined)
    return { overrides: data ?? [] }
  })
}
