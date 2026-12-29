import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { fetchAllPaged } from '../lib/paginate-supabase.js'
import { getDb } from '../db/supabase.js'
import { requireCompanyId } from '../lib/company-scope.js'
import { resolveWorkTimeZone } from '../lib/workforce-local-time.js'
import { companyLocalClock } from '../lib/company-local-time.js'
import { resolveWarehouseFilter } from '../lib/warehouse-scope.js'
import {
  loadCompanyAttendancePolicy,
  readAttendancePolicy,
  classifyDay,
} from '../services/attendance-calendar.js'
import { autoMarkCalendarDay, autoMarkRange } from '../services/auto-attendance.js'
import { findMissingAttendance, runMissingAttendanceReminders } from '../services/missing-attendance.js'
import { registerPushDevice } from '../services/notifications.js'
import {
  employeeAttendanceState,
  employeeCheckIn,
  employeeCheckOut,
  employeeSelfMark,
} from '../services/self-attendance.js'
import { adminActor, writeAuditLog } from '../services/audit-log.js'

const day = z.string().date().refine(s => !s.startsWith('0000'))
const changed = 'These settings changed elsewhere. Reload and review your changes.'
const holidayConflict = 'A holiday already exists for this date, site and region. Edit the existing holiday or choose another date.'
const weekdays = z.array(z.number().int().min(0).max(6)).max(7)
const holidayFields = z.object({
  holiday_date: day,
  name: z.string().trim().min(1).max(120),
  kind: z.enum(['national', 'state', 'festival', 'custom']),
  region_code: z.string().trim().min(1).max(16).nullable(),
  is_active: z.boolean(),
})

function holidayError(error: { code?: string; message: string }, reply: FastifyReply) {
  if (error.code === '23505' || /uq_company_holidays_scope/i.test(error.message)) {
    return reply.code(409).send({ error: holidayConflict })
  }
  return reply.code(503).send({ error: 'Could not update the holiday calendar. Reload and try again.' })
}

async function allowedSite(req: FastifyRequest, reply: FastifyReply, companyId: string, site: string | null | undefined) {
  if (site == null) return true
  if (!z.string().uuid().safeParse(site).success || !resolveWarehouseFilter(req.admin!, site, reply).ok) {
    if (!reply.sent) reply.code(400).send({ error: 'Select a valid site.' })
    return false
  }
  const { data, error } = await getDb().from('warehouses').select('id').eq('company_id', companyId).eq('id', site).maybeSingle()
  if (error || !data) {
    reply.code(error ? 503 : 403).send({ error: 'This site is unavailable for the selected company.' })
    return false
  }
  return true
}

function visibleSites<T extends { warehouse_id: string | null }>(rows: T[], req: FastifyRequest) {
  return rows.filter(row => !row.warehouse_id || req.admin!.warehouse_ids.includes(row.warehouse_id))
}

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
    const policy = await readAttendancePolicy(companyId)
    if (!policy) return reply.code(503).send({ error: 'Could not load the attendance policy. Try again.' })
    reply.header('Cache-Control', 'private, no-store')
    return { policy, supports_expected_policy: true }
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
    const parsed = schema.extend({ expected: schema.optional() }).safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: 'Check the attendance policy values.' })
    const { expected, ...values } = parsed.data
    if (values.timezone) {
      try { new Intl.DateTimeFormat('en', { timeZone: values.timezone }) }
      catch { return reply.code(400).send({ error: 'Choose a valid company timezone.' }) }
    }
    const current = await readAttendancePolicy(companyId)
    if (!current) return reply.code(503).send({ error: 'Could not verify the current policy.' })
    const keys = Object.keys(values) as Array<keyof typeof values>
    const updates = keys.filter(key => current[key] !== values[key])
    if (!updates.length) return { policy: current }
    if (!expected) {
      return reply.code(400).send({ error: 'Reload the attendance policy and save again.' })
    }
    if (updates.some(key => current[key] !== expected[key])) {
      return reply.code(409).send({ error: changed })
    }
    const patch = Object.fromEntries(updates.map(key => [key, values[key]]))
    let update = getDb()
      .from('companies')
      .update({ ...patch, updated_at: new Date().toISOString() })
      .eq('id', companyId)
    for (const key of updates) {
      update = current[key] == null ? update.is(key, null) : update.eq(key, current[key])
    }
    const { data, error } = await update.select(`
        self_attendance_enabled, self_attendance_require_approval, check_in_enabled,
        auto_mark_weekly_offs, auto_mark_holidays, attendance_reminder_enabled,
        attendance_reminder_hour, missing_lookback_days, auto_mark_lookback_days,
        salary_working_days, timezone,
        holiday_region_code
      `)
      .maybeSingle()
    if (error) return reply.code(503).send({ error: 'Could not save the attendance policy. Try again.' })
    if (!data) return reply.code(409).send({ error: changed })
    const actor = adminActor(req)
    await writeAuditLog({
      companyId,
      category: 'company_settings',
      action: 'attendance_policy_update',
      entityType: 'company',
      entityId: companyId,
      ...actor,
      newValues: patch,
    }).catch(() => undefined)
    return { policy: data }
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
    if (error || !data) return reply.code(503).send({ error: 'Could not load weekly offs. Try again.' })
    reply.header('Cache-Control', 'private, no-store')
    return { weekly_offs: visibleSites(data, req), supports_expected_weekdays: true }
  })

  app.put('/api/admin/attendance/weekly-offs', {
    preHandler: [app.authenticateAdmin, app.requirePermission('settings:edit')],
  }, async (req, reply) => {
    const companyId = await companyOrReply(req, reply)
    if (!companyId) return
    const schema = z.object({
      warehouse_id: z.string().uuid().nullable().optional(),
      weekdays,
      expected_weekdays: weekdays,
    }).strict()
    const parsed = schema.safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: 'Select valid weekdays.' })
    const warehouseId = parsed.data.warehouse_id ?? null
    if (!await allowedSite(req, reply, companyId, warehouseId)) return
    const selected = [...new Set(parsed.data.weekdays)].sort()
    const { data, error } = await getDb().rpc('replace_weekly_offs_v1', {
      p_company: companyId,
      p_warehouse: warehouseId,
      p_weekdays: selected,
      p_expected: [...new Set(parsed.data.expected_weekdays)].sort(),
    })
    if (error || !data) {
      return reply.code(503).send({ error: 'Weekly offs could not be saved. Ask your administrator to check calendar setup.' })
    }
    if (data.conflict) return reply.code(409).send({ error: changed })
    if (!Array.isArray(data.weekly_offs)) return reply.code(503).send({ error: 'Could not verify weekly offs.' })
    const result = { weekly_offs: visibleSites(data.weekly_offs, req) }
    if (!data.changed) return result
    const actor = adminActor(req)
    await writeAuditLog({
      companyId,
      category: 'company_settings',
      action: 'weekly_offs_update',
      entityType: 'warehouse_weekly_offs',
      ...actor,
      metadata: { warehouse_id: warehouseId, weekdays: selected },
    }).catch(() => undefined)
    return result
  })

  // ── Holidays ─────────────────────────────────────────────
  app.get('/api/admin/attendance/holidays', {
    preHandler: [app.authenticateAdmin, app.requirePermission('settings:view')],
  }, async (req, reply) => {
    const companyId = await companyOrReply(req, reply)
    if (!companyId) return
    const q = req.query as { year?: string; warehouse_id?: string }
    const year = q.year ? Number(q.year) : new Date().getFullYear()
    if (!Number.isInteger(year) || year < 1000 || year > 9999) return reply.code(400).send({ error: 'Choose a valid year.' })
    if (!await allowedSite(req, reply, companyId, q.warehouse_id)) return
    const { rows, error } = await fetchAllPaged(async (from, to) => {
      let query = getDb().from('company_holidays').select('*', { count: 'exact' })
        .eq('company_id', companyId)
        .gte('holiday_date', `${year}-01-01`).lte('holiday_date', `${year}-12-31`)
        .order('holiday_date').order('id')
      if (q.warehouse_id) query = query.or(`warehouse_id.is.null,warehouse_id.eq.${q.warehouse_id}`)
      return query.range(from, to)
    })
    if (error) return reply.code(503).send({ error: 'Could not load holidays. Try again.' })
    reply.header('Cache-Control', 'private, no-store')
    const scoped = rows.filter(h => h.company_id === companyId &&
      (!q.warehouse_id || !h.warehouse_id || h.warehouse_id === q.warehouse_id))
    return { holidays: visibleSites(scoped, req) }
  })

  app.post('/api/admin/attendance/holidays', {
    preHandler: [app.authenticateAdmin, app.requirePermission('settings:edit')],
  }, async (req, reply) => {
    const companyId = await companyOrReply(req, reply)
    if (!companyId) return
    const schema = z.object({
      holiday_date: day,
      name: holidayFields.shape.name,
      kind: z.enum(['national', 'state', 'festival', 'custom']).default('custom'),
      region_code: holidayFields.shape.region_code.optional(),
      warehouse_id: z.string().uuid().nullable().optional(),
      is_active: z.boolean().optional(),
    })
    const parsed = schema.safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: 'Check the holiday date and name.' })

    if (!await allowedSite(req, reply, companyId, parsed.data.warehouse_id)) return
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
    if (error && (error.code === '23505' || /uq_company_holidays_scope/i.test(error.message))) {
      let existingQ = getDb().from('company_holidays').select('*')
        .eq('company_id', companyId).eq('holiday_date', parsed.data.holiday_date)
      existingQ = parsed.data.warehouse_id
        ? existingQ.eq('warehouse_id', parsed.data.warehouse_id)
        : existingQ.is('warehouse_id', null)
      existingQ = (parsed.data.region_code ?? null)
        ? existingQ.eq('region_code', parsed.data.region_code)
        : existingQ.is('region_code', null)
      const existing = await existingQ.maybeSingle()
      if (existing.error || !existing.data) return holidayError(error, reply)
      if (existing.data.is_active) return holidayError(error, reply)
      const revived = await getDb().from('company_holidays').update({
        name: parsed.data.name,
        kind: parsed.data.kind,
        is_active: true,
      }).eq('id', existing.data.id).eq('company_id', companyId).select('*').single()
      if (revived.error || !revived.data) return holidayError(revived.error ?? error, reply)
      const actor = adminActor(req)
      try {
        await writeAuditLog({
          companyId,
          category: 'company_settings',
          action: 'holiday_reactivate',
          entityType: 'company_holidays',
          entityId: revived.data.id as string,
          ...actor,
          newValues: { holiday_date: parsed.data.holiday_date, name: parsed.data.name },
        })
      } catch {
        return reply.code(503).send({
          error: 'The holiday was saved, but the audit record could not be written. Reload before retrying.',
          holiday: revived.data,
        })
      }
      return { holiday: revived.data }
    }
    if (error) return holidayError(error, reply)
    if (!data) return reply.code(503).send({ error: 'Could not verify the holiday.' })
    const actor = adminActor(req)
    try {
      await writeAuditLog({
        companyId,
        category: 'company_settings',
        action: 'holiday_create',
        entityType: 'company_holidays',
        entityId: data.id as string,
        ...actor,
        newValues: { holiday_date: parsed.data.holiday_date, name: parsed.data.name },
      })
    } catch {
      return reply.code(503).send({
        error: 'The holiday was saved, but the audit record could not be written. Reload before retrying.',
        holiday: data,
      })
    }
    return { holiday: data }
  })

  app.get('/api/admin/attendance/holidays/template', {
    preHandler: [app.authenticateAdmin, app.requirePermission('settings:view')],
  }, async (req, reply) => {
    const companyId = await companyOrReply(req, reply)
    if (!companyId) return
    reply.header('Content-Disposition', 'attachment; filename="holiday-template.csv"')
    reply.type('text/csv; charset=utf-8')
    return 'holiday_date,name,kind,region_code,warehouse_id\n2027-01-01,Example holiday,custom,,\n'
  })

  app.post('/api/admin/attendance/holidays/import', {
    preHandler: [app.authenticateAdmin, app.requirePermission('settings:edit')],
  }, async (req, reply) => {
    const companyId = await companyOrReply(req, reply)
    if (!companyId) return
    const rowSchema = z.object({
      holiday_date: day,
      name: holidayFields.shape.name,
      kind: z.enum(['national', 'state', 'festival', 'custom']).default('custom'),
      region_code: holidayFields.shape.region_code.optional(),
      warehouse_id: z.string().uuid().nullable().optional(),
    })
    const parsed = z.object({ holidays: z.array(rowSchema).min(1).max(366) }).safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: 'Check the holiday import rows.' })

    for (const row of parsed.data.holidays) {
      if (!await allowedSite(req, reply, companyId, row.warehouse_id)) return
    }
    const { data, error } = await getDb().rpc('import_company_holidays_v1', {
      p_company_id: companyId,
      p_rows: parsed.data.holidays,
    })
    if (error || !data) {
      return reply.code(503).send({ error: 'Holiday import could not be completed. No partial import was accepted.' })
    }
    const created = Number(data.created ?? 0)
    const skipped = Array.isArray(data.skipped) ? data.skipped : []
    const holidays = Array.isArray(data.holidays) ? data.holidays : []
    const actor = adminActor(req)
    try {
      await writeAuditLog({
        companyId,
        category: 'company_settings',
        action: 'holiday_import',
        entityType: 'company_holidays',
        entityId: companyId,
        ...actor,
        newValues: { created, skipped: skipped.length },
      })
    } catch {
      return reply.code(503).send({
        error: 'Holidays were imported, but the audit record could not be saved. Reload the calendar before retrying.',
        created,
        skipped,
      })
    }
    return { created, skipped, holidays }
  })

  app.patch('/api/admin/attendance/holidays/:id', {
    preHandler: [app.authenticateAdmin, app.requirePermission('settings:edit')],
  }, async (req, reply) => {
    const companyId = await companyOrReply(req, reply)
    if (!companyId) return
    const { id } = req.params as { id: string }
    const parsed = holidayFields.partial().extend({ expected: holidayFields.optional() }).strict().safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: 'Check the holiday date and name.' })
    const { expected, ...values } = parsed.data
    const db = getDb()
    const { data: current, error: readError } = await db.from('company_holidays').select('*')
      .eq('company_id', companyId).eq('id', id).maybeSingle()
    if (readError) return holidayError(readError, reply)
    if (!current) return reply.code(404).send({ error: 'Holiday not found.' })
    if (!await allowedSite(req, reply, companyId, current.warehouse_id)) return
    const keys = Object.keys(values) as Array<keyof typeof values>
    const updates = keys.filter(key => current[key] !== values[key])
    if (!updates.length) return { holiday: current }
    if (expected && Object.keys(expected).some(key => current[key] !== expected[key as keyof typeof expected])) {
      return reply.code(409).send({ error: changed })
    }
    const patch = Object.fromEntries(updates.map(key => [key, values[key]]))
    let update = db.from('company_holidays').update(patch).eq('id', id).eq('company_id', companyId)
    for (const key of Object.keys(holidayFields.shape)) {
      update = current[key] == null ? update.is(key, null) : update.eq(key, current[key])
    }
    const { data, error } = await update.select('*').maybeSingle()
    if (error) return holidayError(error, reply)
    if (!data) return reply.code(409).send({ error: changed })
    const actor = adminActor(req)
    await writeAuditLog({
      companyId,
      category: 'company_settings',
      action: 'holiday_update',
      entityType: 'company_holidays',
      entityId: id,
      ...actor,
      newValues: patch,
    }).catch(() => undefined)
    return { holiday: data }
  })

  app.delete('/api/admin/attendance/holidays/:id', {
    preHandler: [app.authenticateAdmin, app.requirePermission('settings:edit')],
  }, async (req, reply) => {
    const companyId = await companyOrReply(req, reply)
    if (!companyId) return
    const { id } = req.params as { id: string }
    const db = getDb()
    const { data: current, error: readError } = await db.from('company_holidays').select('*')
      .eq('company_id', companyId).eq('id', id).maybeSingle()
    if (readError) return holidayError(readError, reply)
    if (!current) return { ok: true }
    if (!await allowedSite(req, reply, companyId, current.warehouse_id)) return
    const body = z.object({ expected: holidayFields.optional() }).safeParse(req.body ?? {})
    if (!body.success) return reply.code(400).send({ error: 'Check the holiday details.' })
    const expected = body.data.expected
    if (expected && Object.keys(expected).some(key => current[key] !== expected[key as keyof typeof expected])) {
      return reply.code(409).send({ error: changed })
    }
    let remove = db.from('company_holidays').delete().eq('id', id).eq('company_id', companyId)
    for (const key of Object.keys(holidayFields.shape)) {
      remove = current[key] == null ? remove.is(key, null) : remove.eq(key, current[key])
    }
    const { data, error } = await remove.select('id').maybeSingle()
    if (error) return holidayError(error, reply)
    if (!data) return reply.code(409).send({ error: changed })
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
    if (!parsed.success) return reply.code(400).send({ error: 'Check the auto-mark date and site.' })

    const wh = parsed.data.warehouse_id
    if (!await allowedSite(req, reply, companyId, wh)) return
    if (!wh && !req.admin!.is_super_admin) return reply.code(403).send({ error: 'Choose an assigned site before auto-marking.' })

    if (parsed.data.from && parsed.data.to) {
      const range = await autoMarkRange({
        companyId,
        warehouseId: parsed.data.warehouse_id ?? null,
        from: parsed.data.from,
        to: parsed.data.to,
      })
      if (range.results.some(row => row.error)) return reply.code(409).send({ error: 'Check the attendance register before retrying.' })
      return range
    }

    const policy = await readAttendancePolicy(companyId)
    if (!policy) return reply.code(503).send({ error: 'Could not verify the attendance policy.' })
    const date = parsed.data.date ?? companyLocalClock(await resolveWorkTimeZone(companyId, wh ?? null)).date
    const result = await autoMarkCalendarDay({
      companyId,
      warehouseId: parsed.data.warehouse_id ?? null,
      date,
      forceStatus: parsed.data.force_status ?? null,
    }).catch(() => ({ error: 'Calendar unavailable' }))
    if (result.error) return reply.code(409).send({ error: 'Auto-mark could not be confirmed. Check the attendance register and holiday codes.' })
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
    if (!await allowedSite(req, reply, companyId, q.warehouse_id)) return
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
    if (!await allowedSite(req, reply, companyId, q.warehouse_id)) return
    const to = q.to && day.safeParse(q.to).success ? q.to : companyLocalClock(policy.timezone).date
    const lookback = policy.missing_lookback_days
    const fromDefault = new Date(Date.parse(to) - (lookback - 1) * 86400000).toISOString().slice(0, 10)
    const from = q.from && day.safeParse(q.from).success ? q.from : fromDefault
    try {
      return await findMissingAttendance({
        companyId,
        warehouseId: q.warehouse_id ?? null,
        warehouseIds: req.admin!.is_super_admin ? undefined : req.admin!.warehouse_ids,
        from,
        to,
        includeOffDays: q.include_off_days === '1' || q.include_off_days === 'true',
      })
    } catch (e) {
      return reply.code(503).send({ error: 'Could not verify missing attendance.' })
    }
  })

  app.post('/api/admin/attendance/reminders/run', {
    preHandler: [app.authenticateAdmin, app.requirePermission('attendance:edit')],
  }, async (req, reply) => {
    const companyId = await companyOrReply(req, reply)
    if (!companyId) return
    const sites = req.admin!.is_super_admin ? undefined : req.admin!.warehouse_ids
    if (sites && !sites.length) return reply.code(403).send({ error: 'No sites assigned.' })
    const requestId = z.string().uuid().optional().safeParse((req.body as { request_id?: string })?.request_id)
    if (!requestId.success) return reply.code(400).send({ error: 'Invalid reminder request.' })
    const db = getDb()
    const policy = await readAttendancePolicy(companyId)
    if (!policy?.attendance_reminder_enabled) return reply.code(409).send({ error: 'Enable reminders before running this action.' })
    const today = companyLocalClock(policy.timezone).date
    const key = `manual:${req.admin!.id}:${today}`
    const claim = await db.rpc('claim_automation_job', { p_company: companyId, p_job_type: 'reminders', p_run_key: key })
    if (claim.error) return reply.code(503).send({ error: 'Could not start reminders. Try again later.' })
    if (!claim.data) return reply.code(409).send({ error: 'This reminder request has already started. Check notifications before retrying.' })
    try {
      const result = await runMissingAttendanceReminders(companyId, sites, today)
      if (result.push.failed > 0) {
        await db.rpc('complete_automation_job', { p_job_id: claim.data, p_status: 'failed', p_result: result })
        return reply.code(503).send({
          error: `Reminders were recorded, but ${result.push.failed} push deliveries failed. Check devices before retrying.`,
          ...result,
        })
      }
      const done = await db.rpc('complete_automation_job', { p_job_id: claim.data, p_status: 'succeeded', p_result: result })
      if (done.error || !done.data) throw new Error('Unconfirmed completion')
      return result
    } catch (error) {
      await db.rpc('complete_automation_job', { p_job_id: claim.data, p_status: 'failed', p_result: { error: 'Unconfirmed reminders' } })
      const message = error instanceof Error && /v14 migration/.test(error.message)
        ? error.message
        : 'Reminders may have been sent. Check notifications before trying again.'
      return reply.code(503).send({ error: message })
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
    if (error || !data) return reply.code(503).send({ error: 'Notifications are unavailable.' })
    reply.header('Cache-Control', 'private, no-store')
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
    if (!parsed.success) return reply.code(400).send({ error: 'Check the notification selection.' })
    const now = new Date().toISOString()
    let q = getDb()
      .from('app_notifications')
      .update({ read_at: now })
      .eq('company_id', companyId)
      .eq('audience', 'admin')
      .eq('user_id', req.admin!.id)
      .is('read_at', null)
    if (parsed.data.ids?.length) q = q.in('id', parsed.data.ids)
    const { error } = await q
    if (error) return reply.code(503).send({ error: 'Could not update read status.' })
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
    if (!parsed.success) return reply.code(400).send({ error: 'Check the device token and try again.' })
    const result = await registerPushDevice({
      companyId,
      audience: 'admin',
      userId: req.admin!.id,
      token: parsed.data.token,
      platform: parsed.data.platform,
    })
    if (!result.ok) return reply.code(503).send({ error: 'Could not register this device.' })
    return { ok: true }
  })

  // ── Employee self-attendance / check-in ──────────────────
  const employeeScope = (req: FastifyRequest) => ({
    employeeId: req.employee!.id, companyId: req.employee!.company_id!, warehouseId: req.employee!.warehouse_id ?? null,
  })
  app.get('/api/employee/attendance/policy', {
    preHandler: [app.authenticateEmployee],
  }, async (req, reply) => {
    if (!req.employee!.company_id) return reply.code(403).send({ error: 'Company missing' })
    try {
      const { policy, ...state } = await employeeAttendanceState(employeeScope(req))
      reply.header('Cache-Control', 'private, no-store')
      return { ...state, policy: {
        self_attendance_enabled: policy.self_attendance_enabled,
        self_attendance_require_approval: policy.self_attendance_require_approval,
        check_in_enabled: policy.check_in_enabled,
      } }
    } catch {
      return reply.code(503).send({ error: 'Could not verify today’s attendance. Try again.' })
    }
  })

  for (const action of ['self-mark', 'check-in', 'check-out'] as const) {
    app.post('/api/employee/attendance/' + action, {
      preHandler: [app.authenticateEmployee],
    }, async (req, reply) => {
      if (!req.employee!.company_id) return reply.code(403).send({ error: 'Company missing' })
      const schema = z.object({ date: day.optional(), ...(action === 'self-mark' && {
        status: z.literal('P').optional(), reason: z.string().max(500).nullable().optional(),
      }) }).strict()
      const parsed = schema.safeParse(req.body ?? {})
      if (!parsed.success) return reply.code(400).send({ error: 'Use today’s attendance action.' })
      const input = { ...employeeScope(req), date: parsed.data.date, reason: z.string().nullable().optional().parse(parsed.data.reason) }
      try {
        const result = action === 'self-mark' ? await employeeSelfMark(input)
          : action === 'check-in' ? await employeeCheckIn(input) : await employeeCheckOut(input)
        if (!result.ok) return reply.code(result.status).send({ error: result.error })
        return result
      } catch {
        return reply.code(503).send({ error: 'Could not confirm attendance. Refresh before retrying.' })
      }
    })
  }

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
    if (error || !data) return reply.code(503).send({ error: 'Notifications are unavailable.' })
    reply.header('Cache-Control', 'private, no-store')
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
    if (!parsed.success) return reply.code(400).send({ error: 'Check the notification selection.' })
    const now = new Date().toISOString()
    let q = getDb()
      .from('app_notifications')
      .update({ read_at: now })
      .eq('company_id', emp.company_id)
      .eq('audience', 'employee')
      .eq('employee_id', emp.id)
      .is('read_at', null)
    if (parsed.data.ids?.length) q = q.in('id', parsed.data.ids)
    const { error } = await q
    if (error) return reply.code(503).send({ error: 'Could not update read status.' })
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
    if (!parsed.success) return reply.code(400).send({ error: 'Check the device token and try again.' })
    const result = await registerPushDevice({
      companyId: emp.company_id,
      audience: 'employee',
      employeeId: emp.id,
      token: parsed.data.token,
      platform: parsed.data.platform,
    })
    if (!result.ok) return reply.code(503).send({ error: 'Could not register this device.' })
    return { ok: true }
  })
}
