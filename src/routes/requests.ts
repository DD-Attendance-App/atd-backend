import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import { getDb } from '../db/supabase.js'
import { assertWarehouseAccess, resolveWarehouseFilter } from '../lib/warehouse-scope.js'

const DEFAULT_STATUS: Record<string, string> = {
  leave: 'L',
  half_day: 'H',
  ot_claim: 'OT',
}

function eachDateInclusive(from: string, to: string): string[] {
  const start = new Date(from + 'T00:00:00')
  const end = new Date(to + 'T00:00:00')
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end < start) {
    return [from]
  }
  const out: string[] = []
  const cur = new Date(start)
  while (cur <= end) {
    out.push(cur.toISOString().slice(0, 10))
    cur.setDate(cur.getDate() + 1)
  }
  return out
}

async function applyAttendanceFromRequest(req: {
  employee_id: string
  request_type: string
  date_from: string
  date_to?: string | null
  requested_status?: string | null
  ot_hours?: number | null
}) {
  const status = (req.requested_status || DEFAULT_STATUS[req.request_type] || '').trim()
  if (!status) return { applied: 0, skipped: true as const }

  const dates = eachDateInclusive(req.date_from, req.date_to || req.date_from)
  const db = getDb()
  let applied = 0

  for (const dateStr of dates) {
    const d = new Date(dateStr + 'T00:00:00')
    const month = d.getMonth() + 1
    const year = d.getFullYear()
    const row: Record<string, unknown> = {
      employee_id: req.employee_id,
      date: dateStr,
      month,
      year,
      status,
    }
    if (req.request_type === 'ot_claim' && req.ot_hours != null) {
      row.ot_hours = req.ot_hours
    }
    const { error } = await db
      .from('attendance_records')
      .upsert(row, { onConflict: 'employee_id,date' })
    if (!error) applied++
  }

  return { applied, skipped: false as const }
}

export const requestRoutes: FastifyPluginAsync = async (app) => {
  app.get('/api/admin/requests', {
    preHandler: [app.authenticateAdmin, app.requirePermission('requests:view')],
  }, async (req, reply) => {
    const q = req.query as { status?: string; warehouse_id?: string }
    const scope = resolveWarehouseFilter(req.admin!, q.warehouse_id, reply)
    if (!scope.ok) return

    let query = getDb()
      .from('attendance_requests')
      .select('*, employees!inner(id, name, emp_code, warehouse_id)')
      .order('created_at', { ascending: false })
    if (q.status) query = query.eq('status', q.status)
    if (scope.filterIds?.length === 1) {
      query = query.eq('employees.warehouse_id', scope.filterIds[0])
    } else if (scope.filterIds && scope.filterIds.length > 1) {
      query = query.in('employees.warehouse_id', scope.filterIds)
    }

    const { data, error } = await query
    if (error) throw error
    return { requests: data ?? [] }
  })

  app.patch('/api/admin/requests/:id', {
    preHandler: [app.authenticateAdmin, app.requirePermission('requests:review')],
  }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const schema = z.object({
      status: z.enum(['approved', 'rejected']),
      review_note: z.string().optional().nullable(),
    })
    const parsed = schema.safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() })

    const db = getDb()
    const { data: existing, error: e0 } = await db
      .from('attendance_requests')
      .select('*, employees(warehouse_id)')
      .eq('id', id)
      .maybeSingle()
    if (e0) return reply.code(500).send({ error: e0.message })
    if (!existing) return reply.code(404).send({ error: 'Not found' })

    const empWh = existing.employees
    const whId = Array.isArray(empWh)
      ? empWh[0]?.warehouse_id
      : (empWh as { warehouse_id?: string } | null)?.warehouse_id
    if (!assertWarehouseAccess(req, reply, whId ?? null)) return

    const { data, error } = await db
      .from('attendance_requests')
      .update({
        status: parsed.data.status,
        review_note: parsed.data.review_note ?? null,
        reviewed_by: req.admin!.id,
        reviewed_at: new Date().toISOString(),
      })
      .eq('id', id)
      .select('*')
      .maybeSingle()

    if (error) return reply.code(400).send({ error: error.message })
    if (!data) return reply.code(404).send({ error: 'Not found' })

    let attendanceSync: { applied: number; skipped: boolean; error?: string } | null = null
    if (parsed.data.status === 'approved') {
      try {
        attendanceSync = await applyAttendanceFromRequest(data)
        if (attendanceSync.applied === 0 && !attendanceSync.skipped) {
          attendanceSync = { ...attendanceSync, error: 'No attendance rows applied' }
        }
      } catch (err) {
        req.log.error(err)
        attendanceSync = {
          applied: 0,
          skipped: true,
          error: err instanceof Error ? err.message : 'Attendance sync failed',
        }
      }
    }

    return { request: data, attendanceSync }
  })

  app.get('/api/employee/requests', {
    preHandler: [app.authenticateEmployee],
  }, async (req) => {
    const { data, error } = await getDb()
      .from('attendance_requests')
      .select('*')
      .eq('employee_id', req.employee!.id)
      .order('created_at', { ascending: false })
    if (error) throw error
    return { requests: data ?? [] }
  })

  app.post('/api/employee/requests', {
    preHandler: [app.authenticateEmployee],
  }, async (req, reply) => {
    const schema = z.object({
      request_type: z.enum(['leave', 'half_day', 'ot_claim', 'correction']),
      date_from: z.string().min(8),
      date_to: z.string().optional().nullable(),
      requested_status: z.string().optional().nullable(),
      ot_hours: z.number().optional().nullable(),
      reason: z.string().optional().nullable(),
    })
    const parsed = schema.safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() })

    const body = parsed.data
    const requested_status = body.requested_status
      || DEFAULT_STATUS[body.request_type]
      || null

    if (body.request_type === 'correction' && !requested_status) {
      return reply.code(400).send({ error: 'Correction requires requested_status (e.g. P, A, H)' })
    }

    const { data, error } = await getDb()
      .from('attendance_requests')
      .insert({
        request_type: body.request_type,
        date_from: body.date_from,
        date_to: body.date_to ?? null,
        requested_status,
        ot_hours: body.ot_hours ?? null,
        reason: body.reason ?? null,
        employee_id: req.employee!.id,
        status: 'pending',
      })
      .select('*')
      .single()

    if (error) return reply.code(400).send({ error: error.message })
    return { request: data }
  })
}
