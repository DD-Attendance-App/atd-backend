import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { getDb } from '../db/supabase.js'
import { requireCompanyId } from '../lib/company-scope.js'
import { loadWorkforcePolicy } from '../services/workforce-policy.js'
import { recoverMissingCheckouts } from '../services/work-hours.js'
import { companyLocalClock } from '../lib/company-local-time.js'
import { localDateForCompanyNow } from '../lib/workforce-local-time.js'
import { loadCompanyAttendancePolicy } from '../services/attendance-calendar.js'
import { adminActor, writeAuditLog } from '../services/audit-log.js'

const timeRe = /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/

export const workforceRoutes: FastifyPluginAsync = async (app) => {
  async function companyOr503(req: FastifyRequest, reply: FastifyReply) {
    const company = await requireCompanyId(req, reply)
    if (!company.ok) return null
    return company.companyId
  }

  app.get('/api/admin/workforce/status', {
    preHandler: [app.authenticateAdmin, app.requirePermission('settings:view')],
  }, async (req, reply) => {
    const companyId = await companyOr503(req, reply)
    if (!companyId) return
    const today = await localDateForCompanyNow(companyId)
    const policy = await loadWorkforcePolicy(companyId, today)
    return { policy }
  })

  app.patch('/api/admin/workforce/master', {
    preHandler: [app.authenticateAdmin, app.requirePermission('settings:edit')],
  }, async (req, reply) => {
    const companyId = await companyOr503(req, reply)
    if (!companyId) return
    const body = z.object({ workforce_management_enabled: z.boolean() }).strict().safeParse(req.body)
    if (!body.success) return reply.code(400).send({ error: 'Check the submitted values.' })
    const { data, error } = await getDb().from('companies').update({
      workforce_management_enabled: body.data.workforce_management_enabled,
      updated_at: new Date().toISOString(),
    }).eq('id', companyId).select('workforce_management_enabled').maybeSingle()
    if (error?.message?.match(/does not exist/i)) {
      return reply.code(503).send({ error: 'Apply v12 migration for workforce management.' })
    }
    if (error) return reply.code(400).send({ error: error.message })
    const actor = adminActor(req)
    await writeAuditLog({
      companyId,
      category: 'company_settings',
      action: 'workforce_master_toggle',
      ...actor,
      newValues: { workforce_management_enabled: body.data.workforce_management_enabled },
    }).catch(() => undefined)
    return { workforce_management_enabled: data?.workforce_management_enabled }
  })

  const policySchema = z.object({
    effective_from: z.string().date(),
    effective_to: z.string().date().nullable().optional(),
    shift_scheduling_enabled: z.boolean().optional(),
    work_hours_from_checkin_enabled: z.boolean().optional(),
    late_early_detection_enabled: z.boolean().optional(),
    leave_balance_enabled: z.boolean().optional(),
    overtime_workflow_enabled: z.boolean().optional(),
    default_late_grace_minutes: z.number().int().min(0).max(120).optional(),
    default_early_grace_minutes: z.number().int().min(0).max(120).optional(),
    missing_checkout_policy: z.enum(['none', 'auto_close_shift_end', 'flag_admin']).optional(),
    overtime_payroll_mode: z.enum(['legacy_status', 'hours_on_record', 'hours_bonus']).optional(),
    overtime_hourly_rate: z.number().min(0).nullable().optional(),
    overtime_requires_approval: z.boolean().optional(),
    auto_deduct_leave_on_approval: z.boolean().optional(),
  }).strict()

  app.get('/api/admin/workforce/policy-versions', {
    preHandler: [app.authenticateAdmin, app.requirePermission('settings:view')],
  }, async (req, reply) => {
    const companyId = await companyOr503(req, reply)
    if (!companyId) return
    const { data, error } = await getDb().from('workforce_policy_versions')
      .select('*').eq('company_id', companyId).order('effective_from', { ascending: false })
    if (error?.message?.match(/does not exist/i)) return reply.code(503).send({ error: 'Apply v12 migration.' })
    if (error) return reply.code(400).send({ error: error.message })
    return { versions: data ?? [] }
  })

  app.post('/api/admin/workforce/policy-versions', {
    preHandler: [app.authenticateAdmin, app.requirePermission('settings:edit')],
  }, async (req, reply) => {
    const companyId = await companyOr503(req, reply)
    if (!companyId) return
    const parsed = policySchema.safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: 'Check the submitted values.' })
    const row = { company_id: companyId, ...parsed.data }
    const { data, error } = await getDb().from('workforce_policy_versions').insert(row).select('*').single()
    if (error) return reply.code(400).send({ error: error.message })
    const actor = adminActor(req)
    await writeAuditLog({
      companyId,
      category: 'company_settings',
      action: 'workforce_policy_version',
      entityType: 'workforce_policy_versions',
      entityId: data.id as string,
      ...actor,
      newValues: parsed.data as Record<string, unknown>,
    }).catch(() => undefined)
    return { version: data }
  })

  const shiftSchema = z.object({
    name: z.string().min(1).max(80),
    code: z.string().max(16).optional().nullable(),
    start_local: z.string().regex(timeRe),
    end_local: z.string().regex(timeRe),
    crosses_midnight: z.boolean().optional(),
    paid_break_minutes: z.number().int().min(0).max(240).optional(),
    unpaid_break_minutes: z.number().int().min(0).max(240).optional(),
    late_grace_minutes: z.number().int().min(0).max(120).nullable().optional(),
    early_grace_minutes: z.number().int().min(0).max(120).nullable().optional(),
    expected_work_minutes: z.number().int().min(1).max(24 * 60).optional(),
    effective_from: z.string().date().optional(),
    effective_to: z.string().date().nullable().optional(),
    is_active: z.boolean().optional(),
    sort_order: z.number().int().optional(),
  }).strict()

  app.get('/api/admin/workforce/shifts', {
    preHandler: [app.authenticateAdmin, app.requirePermission('settings:view')],
  }, async (req, reply) => {
    const companyId = await companyOr503(req, reply)
    if (!companyId) return
    const { data, error } = await getDb().from('shift_templates')
      .select('*').eq('company_id', companyId).order('sort_order').order('name')
    if (error?.message?.match(/does not exist/i)) return reply.code(503).send({ error: 'Apply v12 migration.' })
    if (error) return reply.code(400).send({ error: error.message })
    return { shifts: data ?? [] }
  })

  app.post('/api/admin/workforce/shifts', {
    preHandler: [app.authenticateAdmin, app.requirePermission('settings:edit')],
  }, async (req, reply) => {
    const companyId = await companyOr503(req, reply)
    if (!companyId) return
    const parsed = shiftSchema.safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: 'Check the submitted values.' })
    const { data, error } = await getDb().from('shift_templates')
      .insert({ company_id: companyId, ...parsed.data, updated_at: new Date().toISOString() })
      .select('*').single()
    if (error) return reply.code(400).send({ error: error.message })
    const actor = adminActor(req)
    await writeAuditLog({
      companyId,
      category: 'company_settings',
      action: 'workforce_shift_create',
      entityType: 'shift_templates',
      entityId: data.id as string,
      ...actor,
      newValues: { name: parsed.data.name, code: parsed.data.code ?? null },
    }).catch(() => undefined)
    return { shift: data }
  })

  app.patch('/api/admin/workforce/shifts/:id', {
    preHandler: [app.authenticateAdmin, app.requirePermission('settings:edit')],
  }, async (req, reply) => {
    const companyId = await companyOr503(req, reply)
    if (!companyId) return
    const { id } = req.params as { id: string }
    const parsed = shiftSchema.partial().safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: 'Check the submitted values.' })
    const { data, error } = await getDb().from('shift_templates')
      .update({ ...parsed.data, updated_at: new Date().toISOString() })
      .eq('id', id).eq('company_id', companyId).select('*').maybeSingle()
    if (error) return reply.code(400).send({ error: error.message })
    if (!data) return reply.code(404).send({ error: 'Shift not found.' })
    const actor = adminActor(req)
    await writeAuditLog({
      companyId,
      category: 'company_settings',
      action: 'workforce_shift_update',
      entityType: 'shift_templates',
      entityId: id,
      ...actor,
      newValues: parsed.data as Record<string, unknown>,
    }).catch(() => undefined)
    return { shift: data }
  })

  const assignSchema = z.object({
    shift_template_id: z.string().uuid(),
    scope: z.enum(['company', 'warehouse', 'employee']),
    warehouse_id: z.string().uuid().nullable().optional(),
    employee_id: z.string().uuid().nullable().optional(),
    effective_from: z.string().date(),
    effective_to: z.string().date().nullable().optional(),
    priority: z.number().int().optional(),
  }).strict()

  app.get('/api/admin/workforce/shift-assignments', {
    preHandler: [app.authenticateAdmin, app.requirePermission('settings:view')],
  }, async (req, reply) => {
    const companyId = await companyOr503(req, reply)
    if (!companyId) return
    const { data, error } = await getDb().from('shift_assignments')
      .select('*, shift_templates(name, code)').eq('company_id', companyId).order('effective_from', { ascending: false })
    if (error) return reply.code(400).send({ error: error.message })
    return { assignments: data ?? [] }
  })

  app.post('/api/admin/workforce/shift-assignments', {
    preHandler: [app.authenticateAdmin, app.requirePermission('settings:edit')],
  }, async (req, reply) => {
    const companyId = await companyOr503(req, reply)
    if (!companyId) return
    const parsed = assignSchema.safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: 'Check the submitted values.' })
    const { data, error } = await getDb().from('shift_assignments')
      .insert({ company_id: companyId, ...parsed.data }).select('*').single()
    if (error) return reply.code(400).send({ error: error.message })
    const actor = adminActor(req)
    await writeAuditLog({
      companyId,
      category: 'company_settings',
      action: 'workforce_shift_assignment_create',
      entityType: 'shift_assignments',
      entityId: data.id as string,
      ...actor,
      metadata: { scope: parsed.data.scope, shift_template_id: parsed.data.shift_template_id },
    }).catch(() => undefined)
    return { assignment: data }
  })

  const leaveTypeSchema = z.object({
    code: z.string().min(1).max(16),
    label: z.string().min(1).max(80),
    attendance_code: z.string().min(1).max(16).optional(),
    is_paid: z.boolean().optional(),
    counts_against_balance: z.boolean().optional(),
    annual_limit_days: z.number().min(0).nullable().optional(),
    carry_forward_max_days: z.number().min(0).nullable().optional(),
    accrual_days_per_month: z.number().min(0).nullable().optional(),
    effective_from: z.string().date().optional(),
    effective_to: z.string().date().nullable().optional(),
    is_active: z.boolean().optional(),
    sort_order: z.number().int().optional(),
  }).strict()

  app.get('/api/admin/workforce/leave-types', {
    preHandler: [app.authenticateAdmin, app.requirePermission('settings:view')],
  }, async (req, reply) => {
    const companyId = await companyOr503(req, reply)
    if (!companyId) return
    const { data, error } = await getDb().from('leave_types')
      .select('*').eq('company_id', companyId).order('sort_order').order('label')
    if (error) return reply.code(400).send({ error: error.message })
    return { leave_types: data ?? [] }
  })

  app.post('/api/admin/workforce/leave-types', {
    preHandler: [app.authenticateAdmin, app.requirePermission('settings:edit')],
  }, async (req, reply) => {
    const companyId = await companyOr503(req, reply)
    if (!companyId) return
    const parsed = leaveTypeSchema.safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: 'Check the submitted values.' })
    const { data, error } = await getDb().from('leave_types')
      .insert({ company_id: companyId, ...parsed.data }).select('*').single()
    if (error) return reply.code(400).send({ error: error.message })
    const actor = adminActor(req)
    await writeAuditLog({
      companyId,
      category: 'company_settings',
      action: 'workforce_leave_type_create',
      entityType: 'leave_types',
      entityId: data.id as string,
      ...actor,
      newValues: { code: parsed.data.code, label: parsed.data.label },
    }).catch(() => undefined)
    return { leave_type: data }
  })

  app.patch('/api/admin/workforce/leave-types/:id', {
    preHandler: [app.authenticateAdmin, app.requirePermission('settings:edit')],
  }, async (req, reply) => {
    const companyId = await companyOr503(req, reply)
    if (!companyId) return
    const { id } = req.params as { id: string }
    const parsed = leaveTypeSchema.partial().safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: 'Check the submitted values.' })
    const { data, error } = await getDb().from('leave_types')
      .update(parsed.data).eq('id', id).eq('company_id', companyId).select('*').maybeSingle()
    if (error) return reply.code(400).send({ error: error.message })
    if (!data) return reply.code(404).send({ error: 'Leave type not found.' })
    const actor = adminActor(req)
    await writeAuditLog({
      companyId,
      category: 'company_settings',
      action: 'workforce_leave_type_update',
      entityType: 'leave_types',
      entityId: id,
      ...actor,
      newValues: parsed.data as Record<string, unknown>,
    }).catch(() => undefined)
    return { leave_type: data }
  })

  app.post('/api/admin/workforce/leave-balances/opening', {
    preHandler: [app.authenticateAdmin, app.requirePermission('settings:edit')],
  }, async (req, reply) => {
    const companyId = await companyOr503(req, reply)
    if (!companyId) return
    const body = z.object({
      employee_id: z.string().uuid(),
      leave_type_id: z.string().uuid(),
      balance_days: z.number(),
      effective_date: z.string().date().optional(),
      note: z.string().optional(),
    }).strict().safeParse(req.body)
    if (!body.success) return reply.code(400).send({ error: 'Check the submitted values.' })
    const { data, error } = await getDb().rpc('post_leave_ledger_v1', {
      p_company: companyId,
      p_employee: body.data.employee_id,
      p_leave_type: body.data.leave_type_id,
      p_effective: body.data.effective_date ?? new Date().toISOString().slice(0, 10),
      p_delta: body.data.balance_days,
      p_kind: 'opening',
      p_request: null,
      p_note: body.data.note ?? 'Opening balance',
      p_actor: req.admin!.id,
      p_idempotency_key: `opening:${body.data.employee_id}:${body.data.leave_type_id}`,
    })
    if (error) return reply.code(400).send({ error: error.message })
    return { ledger_id: data }
  })

  app.get('/api/admin/workforce/overtime', {
    preHandler: [app.authenticateAdmin, app.requirePermission('attendance:view')],
  }, async (req, reply) => {
    const companyId = await companyOr503(req, reply)
    if (!companyId) return
    const q = req.query as { status?: string }
    let query = getDb().from('overtime_entries').select('*, employees(name, emp_code)')
      .eq('company_id', companyId).order('work_date', { ascending: false }).limit(200)
    if (q.status) query = query.eq('status', q.status)
    const { data, error } = await query
    if (error) return reply.code(400).send({ error: error.message })
    return { entries: data ?? [] }
  })

  app.patch('/api/admin/workforce/overtime/:id', {
    preHandler: [app.authenticateAdmin, app.requirePermission('attendance:edit')],
  }, async (req, reply) => {
    const companyId = await companyOr503(req, reply)
    if (!companyId) return
    const { id } = req.params as { id: string }
    const body = z.object({
      status: z.enum(['approved', 'rejected']),
      note: z.string().optional(),
    }).strict().safeParse(req.body)
    if (!body.success) return reply.code(400).send({ error: 'Check the submitted values.' })
    const { data, error } = await getDb().from('overtime_entries').update({
      status: body.data.status,
      note: body.data.note ?? null,
      reviewed_by: req.admin!.id,
      reviewed_at: new Date().toISOString(),
    }).eq('id', id).eq('company_id', companyId).select('*').maybeSingle()
    if (error) return reply.code(400).send({ error: error.message })
    if (!data) return reply.code(404).send({ error: 'Not found.' })
    if (body.data.status === 'approved') {
      const policy = await loadWorkforcePolicy(companyId, data.work_date as string)
      if (policy.overtime_payroll_mode === 'hours_on_record') {
        await getDb().from('attendance_records').update({ ot_hours: data.hours })
          .eq('company_id', companyId).eq('employee_id', data.employee_id).eq('date', data.work_date)
      }
    }
    const actor = adminActor(req)
    await writeAuditLog({
      companyId,
      category: 'attendance',
      action: `ot_${body.data.status}`,
      entityType: 'overtime_entries',
      entityId: id,
      ...actor,
      metadata: { work_date: data.work_date, hours: data.hours },
    }).catch(() => undefined)
    return { entry: data }
  })

  app.post('/api/admin/workforce/missing-checkouts/run', {
    preHandler: [app.authenticateAdmin, app.requirePermission('attendance:edit')],
  }, async (req, reply) => {
    const companyId = await companyOr503(req, reply)
    if (!companyId) return
    const att = await loadCompanyAttendancePolicy(companyId)
    const clock = companyLocalClock(att.timezone)
    const result = await recoverMissingCheckouts(companyId, clock.date)
    return result
  })

  app.post('/api/admin/workforce/leave-accrual/run', {
    preHandler: [app.authenticateAdmin, app.requirePermission('settings:edit')],
  }, async (req, reply) => {
    const companyId = await companyOr503(req, reply)
    if (!companyId) return
    const body = z.object({
      year: z.number().int().min(2000).max(2100),
      month: z.number().int().min(1).max(12),
    }).strict().safeParse(req.body)
    if (!body.success) return reply.code(400).send({ error: 'Check the submitted values.' })
    const { runLeaveAccrual } = await import('../services/leave-accrual.js')
    return runLeaveAccrual(companyId, body.data.year, body.data.month)
  })

  app.get('/api/admin/workforce/setup/suggested', {
    preHandler: [app.authenticateAdmin, app.requirePermission('settings:view')],
  }, async () => ({
    shifts: [
      { name: 'Day shift', start_local: '09:00:00', end_local: '18:00:00', crosses_midnight: false, expected_work_minutes: 480, unpaid_break_minutes: 60 },
      { name: 'Night shift', start_local: '22:00:00', end_local: '06:00:00', crosses_midnight: true, expected_work_minutes: 480, unpaid_break_minutes: 30 },
    ],
    leave_types: [
      { code: 'CL', label: 'Casual leave', accrual_days_per_month: 1, annual_limit_days: 12, carry_forward_enabled: false },
      { code: 'SL', label: 'Sick leave', accrual_days_per_month: 0.5, annual_limit_days: 6, carry_forward_enabled: true, carry_forward_max_days: 3 },
    ],
    policy_version: {
      effective_from: new Date().toISOString().slice(0, 10),
      shift_scheduling_enabled: true,
      work_hours_from_checkin_enabled: true,
      late_early_detection_enabled: true,
      leave_balance_enabled: true,
      overtime_workflow_enabled: true,
      overtime_payroll_mode: 'legacy_status' as const,
      default_late_grace_minutes: 10,
      default_early_grace_minutes: 10,
      missing_checkout_policy: 'flag_admin' as const,
    },
  }))

  app.post('/api/admin/workforce/setup/apply', {
    preHandler: [app.authenticateAdmin, app.requirePermission('settings:edit')],
  }, async (req, reply) => {
    const companyId = await companyOr503(req, reply)
    if (!companyId) return
    const body = z.object({
      enable_master: z.boolean().optional(),
      apply_policy: z.boolean().optional(),
      apply_shifts: z.boolean().optional(),
      apply_leave_types: z.boolean().optional(),
      assign_company_shift: z.boolean().optional(),
    }).strict().safeParse(req.body ?? {})
  if (!body.success) return reply.code(400).send({ error: 'Check the submitted values.' })
    const opts = body.data
    const today = await localDateForCompanyNow(companyId)

    if (opts.enable_master !== false) {
      await getDb().from('companies').update({ workforce_management_enabled: true }).eq('id', companyId)
    }
    const suggested = {
      policy: {
        effective_from: today,
        shift_scheduling_enabled: true,
        work_hours_from_checkin_enabled: true,
        late_early_detection_enabled: true,
        leave_balance_enabled: true,
        overtime_workflow_enabled: true,
        overtime_payroll_mode: 'legacy_status',
        default_late_grace_minutes: 10,
        default_early_grace_minutes: 10,
        missing_checkout_policy: 'flag_admin',
      },
      shifts: [
        { name: 'Day shift', start_local: '09:00:00', end_local: '18:00:00', crosses_midnight: false, expected_work_minutes: 480, unpaid_break_minutes: 60 },
      ],
      leave_types: [
        { code: 'CL', label: 'Casual leave', accrual_days_per_month: 1, annual_limit_days: 12 },
        { code: 'SL', label: 'Sick leave', accrual_days_per_month: 0.5, annual_limit_days: 6, carry_forward_enabled: true, carry_forward_max_days: 3 },
      ],
    }

    let shiftId: string | null = null
    if (opts.apply_shifts !== false) {
      for (const s of suggested.shifts) {
        const { data } = await getDb().from('shift_templates').insert({ company_id: companyId, ...s }).select('id').single()
        shiftId = data?.id ?? shiftId
      }
    }
    if (opts.apply_policy !== false) {
      await getDb().from('workforce_policy_versions').insert({ company_id: companyId, ...suggested.policy })
    }
    if (opts.apply_leave_types !== false) {
      for (const lt of suggested.leave_types) {
        await getDb().from('leave_types').insert({ company_id: companyId, effective_from: today, ...lt })
      }
    }
    if (opts.assign_company_shift !== false && shiftId) {
      await getDb().from('shift_assignments').insert({
        company_id: companyId,
        shift_template_id: shiftId,
        scope: 'company',
        effective_from: today,
      })
    }
    const actor = adminActor(req)
    await writeAuditLog({
      companyId,
      category: 'company_settings',
      action: 'workforce_setup_apply',
      ...actor,
      metadata: { ...opts },
    }).catch(() => undefined)
    return { ok: true, workforce_management_enabled: true }
  })

  app.get('/api/employee/workforce/today', {
    preHandler: [app.authenticateEmployee],
  }, async (req) => {
    const emp = req.employee!
    const companyId = emp.company_id
    if (!companyId) return { enabled: false }
    const { localDateForEmployeeNow } = await import('../lib/workforce-local-time.js')
    const { data: empRow } = await getDb().from('employees').select('warehouse_id').eq('id', emp.id).maybeSingle()
    const today = await localDateForEmployeeNow(companyId, empRow?.warehouse_id ?? null)
    const policy = await loadWorkforcePolicy(companyId, today)
    if (!policy.workforce_management_enabled) return { enabled: false, policy }

    const { resolveEmployeeShift } = await import('../services/work-hours.js')
    const shift = policy.shift_scheduling_enabled
      ? await resolveEmployeeShift(companyId, emp.id, today)
      : null

    let balances: unknown[] = []
    let leave_types: unknown[] = []
    if (policy.leave_balance_enabled) {
      const [{ data: bal }, { data: types }] = await Promise.all([
        getDb().from('leave_balances')
          .select('balance_days, as_of_date, leave_type_id, leave_types(code, label)')
          .eq('employee_id', emp.id).eq('company_id', companyId),
        getDb().from('leave_types')
          .select('id, code, label, annual_limit_days')
          .eq('company_id', companyId).eq('is_active', true).order('sort_order'),
      ])
      balances = bal ?? []
      leave_types = types ?? []
    }

    const { data: punch } = await getDb().from('attendance_check_ins')
      .select('*').eq('employee_id', emp.id).eq('work_date', today).maybeSingle()

    return { enabled: true, policy, shift, punch, leave_balances: balances, leave_types }
  })
}