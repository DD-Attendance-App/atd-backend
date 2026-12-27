import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import { getDb } from '../db/supabase.js'
import { requireCompanyId } from '../lib/company-scope.js'
import { resolveWarehouseFilter } from '../lib/warehouse-scope.js'
import {
  loadCompanyAttendancePolicy,
  classifyDay,
} from '../services/attendance-calendar.js'
import { autoMarkCalendarDay, autoMarkRange } from '../services/auto-attendance.js'
import { findMissingAttendance, runMissingAttendanceReminders } from '../services/missing-attendance.js'
import { registerPushDevice } from '../services/notifications.js'
import {
  employeeCheckIn,
  employeeCheckOut,
  employeeSelfMark,
} from '../services/self-attendance.js'
import { adminActor, writeAuditLog } from '../services/audit-log.js'

const day = z.string().date().refine(s => !s.startsWith('0000'))

async function companyOrReply(req: Parameters<typeof requireCompanyId>[0], reply: Parameters<typeof requireCompanyId>[1]) {
  const scope = await requireCompanyId(req, reply)
  if (!scope.ok) return null
  if (scope.legacy || !scope.companyId || scope.companyId !== req.admin!.company_id) {
    reply.code(403).send({ error: 'Select an authorized company first.' })
    return null
  }
  return scope.companyId
}

export const attendanceAutomationRoutes: FastifyPluginAsync = async (app) => {
  // ── Admin policy ─────────────────────────────────────────
  app.get('/api/admin/attendance/policy', {
    preHandler: [app.authenticateAdmin, app.requirePermission('settings:view')],
  }, async (req, reply) => {
    const companyId = await companyOrReply(req, reply)
    if (!companyId) return
    return { policy: await loadCompanyAttendancePolicy(companyId) }
  })

  app.patch('/api/admin/attendance/policy', {
    preHandler: [app.authenticateAdmin, app.requirePermission('settings:edit')],
  }, async (req, reply) => {
    const companyId = await companyOrReply(req, reply)
    if (!companyId) return
    const schema = z.object({
      self_attendance_enabled: z.boolean().optional(),
      self_attendance_require_approval: z.boolean().optional(),
      check_in_enabled: z.boolean().optional(),
      auto_mark_weekly_offs: z.boolean().optional(),
      auto_mark_holidays: z.boolean().optional(),
      attendance_reminder_enabled: z.boolean().optional(),
      attendance_reminder_hour: z.number().int().min(0).max(23).optional(),
      missing_lookback_days: z.number().int().min(1).max(62).optional(),
      auto_mark_lookback_days: z.number().int().min(1).max(62).optional(),
      salary_working_days: z.number().int().min(1).max(31).optional(),
      timezone: z.string().min(1).max(64).optional(),
      holiday_region_code: z.string().min(1).max(16).nullable().optional(),
    }).strict()
    const parsed = schema.safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() })

    const patch = { ...parsed.data, updated_at: new Date().toISOString() }
    const { data, error } = await getDb()
      .from('companies')
      .update(patch)
      .eq('id', companyId)
      .select(`
        self_attendance_enabled, self_attendance_require_approval, check_in_enabled,
        auto_mark_weekly_offs, auto_mark_holidays, attendance_reminder_enabled,
        attendance_reminder_hour, missing_lookback_days, auto_mark_lookback_days,
        salary_working_days, timezone,
        holiday_region_code
      `)
      .maybeSingle()
    if (error) {
      if (/column .* does not exist/i.test(error.message)) {
        return reply.code(503).send({ error: 'Apply v10 migration to enable attendance policy.' })
      }
      return reply.code(400).send({ error: error.message })
    }
    const actor = adminActor(req)
    await writeAuditLog({
      companyId,
      category: 'company_settings',
      action: 'attendance_policy_update',
      entityType: 'company',
      entityId: companyId,
      ...actor,
      newValues: parsed.data as Record<string, unknown>,
    }).catch(() => undefined)
    return { policy: data ?? await loadCompanyAttendancePolicy(companyId) }
  })

  // ── Weekly offs ──────────────────────────────────────────
  app.get('/api/admin/attendance/weekly-offs', {
    preHandler: [app.authenticateAdmin, app.requirePermission('settings:view')],
  }, async (req, reply) => {
    const companyId = await companyOrReply(req, reply)
    if (!companyId) return
    const { data, error } = await getDb()
      .from('warehouse_weekly_offs')
      .select('*')
      .eq('company_id', companyId)
      .order('weekday')
    if (error) {
      if (/does not exist|schema cache/i.test(error.message)) return { weekly_offs: [] }
      return reply.code(500).send({ error: error.message })
    }
    return { weekly_offs: data ?? [] }
  })

  app.put('/api/admin/attendance/weekly-offs', {
    preHandler: [app.authenticateAdmin, app.requirePermission('settings:edit')],
  }, async (req, reply) => {
    const companyId = await companyOrReply(req, reply)
    if (!companyId) return
    const schema = z.object({
      warehouse_id: z.string().uuid().nullable().optional(),
      weekdays: z.array(z.number().int().min(0).max(6)).min(0).max(7),
    })
    const parsed = schema.safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() })

    const warehouseId = parsed.data.warehouse_id ?? null
    const db = getDb()
    let del = db.from('warehouse_weekly_offs').delete().eq('company_id', companyId)
    del = warehouseId == null
      ? del.is('warehouse_id', null)
      : del.eq('warehouse_id', warehouseId)
    await del

    const rows = [...new Set(parsed.data.weekdays)].map(weekday => ({
      company_id: companyId,
      warehouse_id: warehouseId,
      weekday,
      is_active: true,
    }))
    if (rows.length) {
      const { error } = await db.from('warehouse_weekly_offs').insert(rows)
      if (error) {
        if (/does not exist|schema cache/i.test(error.message)) {
          return reply.code(503).send({ error: 'Apply v10 migration for weekly offs.' })
        }
        return reply.code(400).send({ error: error.message })
      }
    }
    const { data } = await db.from('warehouse_weekly_offs').select('*').eq('company_id', companyId)
    const actor = adminActor(req)
    await writeAuditLog({
      companyId,
      category: 'company_settings',
      action: 'weekly_offs_update',
      entityType: 'warehouse_weekly_offs',
      ...actor,
      metadata: { warehouse_id: warehouseId, weekdays: parsed.data.weekdays },
    }).catch(() => undefined)
    return { weekly_offs: data ?? [] }
  })

  // ── Holidays ─────────────────────────────────────────────
  app.get('/api/admin/attendance/holidays', {
    preHandler: [app.authenticateAdmin, app.requirePermission('settings:view')],
  }, async (req, reply) => {
    const companyId = await companyOrReply(req, reply)
    if (!companyId) return
    const q = req.query as { year?: string; warehouse_id?: string }
    const year = Number(q.year) || new Date().getFullYear()
    let query = getDb()
      .from('company_holidays')
      .select('*')
      .eq('company_id', companyId)
      .gte('holiday_date', `${year}-01-01`)
      .lte('holiday_date', `${year}-12-31`)
      .order('holiday_date')
    if (q.warehouse_id) query = query.or(`warehouse_id.is.null,warehouse_id.eq.${q.warehouse_id}`)
    const { data, error } = await query
    if (error) {
      if (/does not exist|schema cache/i.test(error.message)) return { holidays: [] }
      return reply.code(500).send({ error: error.message })
    }
    return { holidays: data ?? [] }
  })

  app.post('/api/admin/attendance/holidays', {
    preHandler: [app.authenticateAdmin, app.requirePermission('settings:edit')],
  }, async (req, reply) => {
    const companyId = await companyOrReply(req, reply)
    if (!companyId) return
    const schema = z.object({
      holiday_date: day,
      name: z.string().min(1).max(120),
      kind: z.enum(['national', 'state', 'festival', 'custom']).default('custom'),
      region_code: z.string().min(1).max(16).nullable().optional(),
      warehouse_id: z.string().uuid().nullable().optional(),
      is_active: z.boolean().optional(),
    })
    const parsed = schema.safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() })

    const { data, error } = await getDb()
      .from('company_holidays')
      .insert({
        company_id: companyId,
        holiday_date: parsed.data.holiday_date,
        name: parsed.data.name,
        kind: parsed.data.kind,
        region_code: parsed.data.region_code ?? null,
        warehouse_id: parsed.data.warehouse_id ?? null,
        is_active: parsed.data.is_active ?? true,
      })
      .select('*')
      .single()
    if (error) {
      if (/does not exist|schema cache/i.test(error.message)) {
        return reply.code(503).send({ error: 'Apply v10 migration for holidays.' })
      }
      return reply.code(400).send({ error: error.message })
    }
    const actor = adminActor(req)
    await writeAuditLog({
      companyId,
      category: 'company_settings',
      action: 'holiday_create',
      entityType: 'company_holidays',
      entityId: data.id as string,
      ...actor,
      newValues: { holiday_date: parsed.data.holiday_date, name: parsed.data.name },
    }).catch(() => undefined)
    return { holiday: data }
  })

  app.patch('/api/admin/attendance/holidays/:id', {
    preHandler: [app.authenticateAdmin, app.requirePermission('settings:edit')],
  }, async (req, reply) => {
    const companyId = await companyOrReply(req, reply)
    if (!companyId) return
    const { id } = req.params as { id: string }
    const schema = z.object({
      name: z.string().min(1).max(120).optional(),
      kind: z.enum(['national', 'state', 'festival', 'custom']).optional(),
      region_code: z.string().min(1).max(16).nullable().optional(),
      is_active: z.boolean().optional(),
    })
    const parsed = schema.safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() })
    const { data, error } = await getDb()
      .from('company_holidays')
      .update(parsed.data)
      .eq('id', id)
      .eq('company_id', companyId)
      .select('*')
      .maybeSingle()
    if (error) return reply.code(400).send({ error: error.message })
    if (!data) return reply.code(404).send({ error: 'Not found' })
    const actor = adminActor(req)
    await writeAuditLog({
      companyId,
      category: 'company_settings',
      action: 'holiday_update',
      entityType: 'company_holidays',
      entityId: id,
      ...actor,
      newValues: parsed.data as Record<string, unknown>,
    }).catch(() => undefined)
    return { holiday: data }
  })

  app.delete('/api/admin/attendance/holidays/:id', {
    preHandler: [app.authenticateAdmin, app.requirePermission('settings:edit')],
  }, async (req, reply) => {
    const companyId = await companyOrReply(req, reply)
    if (!companyId) return
    const { id } = req.params as { id: string }
    const { error } = await getDb()
      .from('company_holidays')
      .delete()
      .eq('id', id)
      .eq('company_id', companyId)
    if (error) return reply.code(400).send({ error: error.message })
    const actor = adminActor(req)
    await writeAuditLog({
      companyId,
      category: 'company_settings',
      action: 'holiday_delete',
      entityType: 'company_holidays',
      entityId: id,
      ...actor,
    }).catch(() => undefined)
    return { ok: true }
  })

  // ── Auto-mark ────────────────────────────────────────────
  app.post('/api/admin/attendance/auto-mark', {
    preHandler: [app.authenticateAdmin, app.requirePermission('attendance:edit')],
  }, async (req, reply) => {
    const companyId = await companyOrReply(req, reply)
    if (!companyId) return
    const schema = z.object({
      date: day.optional(),
      from: day.optional(),
      to: day.optional(),
      warehouse_id: z.string().uuid().nullable().optional(),
      force_status: z.enum(['WO', 'HD']).nullable().optional(),
    })
    const parsed = schema.safeParse(req.body ?? {})
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() })

    const wh = parsed.data.warehouse_id
    if (wh !== undefined && wh !== null) {
      const scope = resolveWarehouseFilter(req.admin!, wh, reply)
      if (!scope.ok) return
    }

    if (parsed.data.from && parsed.data.to) {
      return autoMarkRange({
        companyId,
        warehouseId: parsed.data.warehouse_id ?? null,
        from: parsed.data.from,
        to: parsed.data.to,
      })
    }

    const date = parsed.data.date ?? new Date().toISOString().slice(0, 10)
    const result = await autoMarkCalendarDay({
      companyId,
      warehouseId: parsed.data.warehouse_id ?? null,
      date,
      forceStatus: parsed.data.force_status ?? null,
    })
    return { result }
  })

  app.get('/api/admin/attendance/day-kind', {
    preHandler: [app.authenticateAdmin, app.requirePermission('attendance:view')],
  }, async (req, reply) => {
    const companyId = await companyOrReply(req, reply)
    if (!companyId) return
    const q = req.query as { date?: string; warehouse_id?: string }
    if (!q.date || !day.safeParse(q.date).success) {
      return reply.code(400).send({ error: 'date required (YYYY-MM-DD)' })
    }
    return classifyDay(companyId, q.warehouse_id ?? null, q.date)
  })

  // ── Missing attendance ───────────────────────────────────
  app.get('/api/admin/attendance/missing', {
    preHandler: [app.authenticateAdmin, app.requirePermission('attendance:view')],
  }, async (req, reply) => {
    const companyId = await companyOrReply(req, reply)
    if (!companyId) return
    const q = req.query as { from?: string; to?: string; warehouse_id?: string; include_off_days?: string }
    const policy = await loadCompanyAttendancePolicy(companyId)
    const to = q.to && day.safeParse(q.to).success ? q.to : new Date().toISOString().slice(0, 10)
    const lookback = policy.missing_lookback_days
    const fromDefault = new Date(Date.parse(to) - (lookback - 1) * 86400000).toISOString().slice(0, 10)
    const from = q.from && day.safeParse(q.from).success ? q.from : fromDefault
    try {
      return await findMissingAttendance({
        companyId,
        warehouseId: q.warehouse_id ?? null,
        from,
        to,
        includeOffDays: q.include_off_days === '1' || q.include_off_days === 'true',
      })
    } catch (e) {
      return reply.code(500).send({ error: e instanceof Error ? e.message : 'Failed' })
    }
  })

  app.post('/api/admin/attendance/reminders/run', {
    preHandler: [app.authenticateAdmin, app.requirePermission('attendance:edit')],
  }, async (req, reply) => {
    const companyId = await companyOrReply(req, reply)
    if (!companyId) return
    try {
      return await runMissingAttendanceReminders(companyId)
    } catch (e) {
      return reply.code(500).send({ error: e instanceof Error ? e.message : 'Failed' })
    }
  })

  // ── Notifications (admin) ────────────────────────────────
  app.get('/api/admin/notifications', {
    preHandler: [app.authenticateAdmin],
  }, async (req, reply) => {
    const companyId = await companyOrReply(req, reply)
    if (!companyId) return
    const { data, error } = await getDb()
      .from('app_notifications')
      .select('*')
      .eq('company_id', companyId)
      .eq('audience', 'admin')
      .eq('user_id', req.admin!.id)
      .order('created_at', { ascending: false })
      .limit(50)
    if (error) {
      if (/does not exist|schema cache/i.test(error.message)) return { notifications: [], unread: 0 }
      return reply.code(500).send({ error: error.message })
    }
    const notifications = data ?? []
    return { notifications, unread: notifications.filter(n => !n.read_at).length }
  })

  app.post('/api/admin/notifications/read', {
    preHandler: [app.authenticateAdmin],
  }, async (req, reply) => {
    const companyId = await companyOrReply(req, reply)
    if (!companyId) return
    const schema = z.object({ ids: z.array(z.string().uuid()).optional() })
    const parsed = schema.safeParse(req.body ?? {})
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() })
    const now = new Date().toISOString()
    let q = getDb()
      .from('app_notifications')
      .update({ read_at: now })
      .eq('company_id', companyId)
      .eq('audience', 'admin')
      .eq('user_id', req.admin!.id)
      .is('read_at', null)
    if (parsed.data.ids?.length) q = q.in('id', parsed.data.ids)
    await q
    return { ok: true }
  })

  app.post('/api/admin/push/register', {
    preHandler: [app.authenticateAdmin],
  }, async (req, reply) => {
    const companyId = await companyOrReply(req, reply)
    if (!companyId) return
    const parsed = z.object({
      token: z.string().min(10).max(512),
      platform: z.string().optional(),
    }).safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() })
    const result = await registerPushDevice({
      companyId,
      audience: 'admin',
      userId: req.admin!.id,
      token: parsed.data.token,
      platform: parsed.data.platform,
    })
    if (!result.ok) return reply.code(503).send({ error: result.error })
    return { ok: true }
  })

  // ── Employee self-attendance / check-in ──────────────────
  app.get('/api/employee/attendance/policy', {
    preHandler: [app.authenticateEmployee],
  }, async (req, reply) => {
    const companyId = req.employee!.company_id
    if (!companyId) return reply.code(403).send({ error: 'Company missing' })
    const policy = await loadCompanyAttendancePolicy(companyId)
    const today = new Date().toISOString().slice(0, 10)
    const dayKind = await classifyDay(companyId, req.employee!.warehouse_id ?? null, today)
    const { data: punch } = await getDb()
      .from('attendance_check_ins')
      .select('*')
      .eq('employee_id', req.employee!.id)
      .eq('work_date', today)
      .maybeSingle()
    return {
      policy: {
        self_attendance_enabled: policy.self_attendance_enabled,
        self_attendance_require_approval: policy.self_attendance_require_approval,
        check_in_enabled: policy.check_in_enabled,
      },
      today,
      day_kind: dayKind,
      punch: punch ?? null,
      today_status: null as string | null,
    }
  })

  app.post('/api/employee/attendance/self-mark', {
    preHandler: [app.authenticateEmployee],
  }, async (req, reply) => {
    const emp = req.employee!
    if (!emp.company_id) return reply.code(403).send({ error: 'Company missing' })
    const schema = z.object({
      date: day.optional(),
      status: z.string().min(1).max(10).optional(),
      reason: z.string().max(500).optional().nullable(),
    })
    const parsed = schema.safeParse(req.body ?? {})
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() })
    const result = await employeeSelfMark({
      employeeId: emp.id,
      companyId: emp.company_id,
      warehouseId: emp.warehouse_id ?? null,
      date: parsed.data.date ?? new Date().toISOString().slice(0, 10),
      status: parsed.data.status,
      reason: parsed.data.reason,
    })
    if (!result.ok) return reply.code(result.status).send({ error: result.error })
    return result
  })

  app.post('/api/employee/attendance/check-in', {
    preHandler: [app.authenticateEmployee],
  }, async (req, reply) => {
    const emp = req.employee!
    if (!emp.company_id) return reply.code(403).send({ error: 'Company missing' })
    const schema = z.object({
      date: day.optional(),
      also_self_mark: z.boolean().optional(),
    })
    const parsed = schema.safeParse(req.body ?? {})
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() })
    const result = await employeeCheckIn({
      employeeId: emp.id,
      companyId: emp.company_id,
      warehouseId: emp.warehouse_id ?? null,
      date: parsed.data.date ?? new Date().toISOString().slice(0, 10),
      alsoSelfMark: parsed.data.also_self_mark,
    })
    if (!result.ok) return reply.code(result.status).send({ error: result.error })
    return result
  })

  app.post('/api/employee/attendance/check-out', {
    preHandler: [app.authenticateEmployee],
  }, async (req, reply) => {
    const emp = req.employee!
    if (!emp.company_id) return reply.code(403).send({ error: 'Company missing' })
    const schema = z.object({ date: day.optional() })
    const parsed = schema.safeParse(req.body ?? {})
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() })
    const result = await employeeCheckOut({
      employeeId: emp.id,
      companyId: emp.company_id,
      date: parsed.data.date ?? new Date().toISOString().slice(0, 10),
    })
    if (!result.ok) return reply.code(result.status).send({ error: result.error })
    return result
  })

  app.get('/api/employee/notifications', {
    preHandler: [app.authenticateEmployee],
  }, async (req, reply) => {
    const emp = req.employee!
    if (!emp.company_id) return reply.code(403).send({ error: 'Company missing' })
    const { data, error } = await getDb()
      .from('app_notifications')
      .select('*')
      .eq('company_id', emp.company_id)
      .eq('audience', 'employee')
      .eq('employee_id', emp.id)
      .order('created_at', { ascending: false })
      .limit(50)
    if (error) {
      if (/does not exist|schema cache/i.test(error.message)) return { notifications: [], unread: 0 }
      return reply.code(500).send({ error: error.message })
    }
    const notifications = data ?? []
    return { notifications, unread: notifications.filter(n => !n.read_at).length }
  })

  app.post('/api/employee/notifications/read', {
    preHandler: [app.authenticateEmployee],
  }, async (req, reply) => {
    const emp = req.employee!
    if (!emp.company_id) return reply.code(403).send({ error: 'Company missing' })
    const schema = z.object({ ids: z.array(z.string().uuid()).optional() })
    const parsed = schema.safeParse(req.body ?? {})
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() })
    const now = new Date().toISOString()
    let q = getDb()
      .from('app_notifications')
      .update({ read_at: now })
      .eq('company_id', emp.company_id)
      .eq('audience', 'employee')
      .eq('employee_id', emp.id)
      .is('read_at', null)
    if (parsed.data.ids?.length) q = q.in('id', parsed.data.ids)
    await q
    return { ok: true }
  })

  app.post('/api/employee/push/register', {
    preHandler: [app.authenticateEmployee],
  }, async (req, reply) => {
    const emp = req.employee!
    if (!emp.company_id) return reply.code(403).send({ error: 'Company missing' })
    const parsed = z.object({
      token: z.string().min(10).max(512),
      platform: z.string().optional(),
    }).safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() })
    const result = await registerPushDevice({
      companyId: emp.company_id,
      audience: 'employee',
      employeeId: emp.id,
      token: parsed.data.token,
      platform: parsed.data.platform,
    })
    if (!result.ok) return reply.code(503).send({ error: result.error })
    return { ok: true }
  })
}
