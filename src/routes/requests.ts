import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import { getDb } from '../db/supabase.js'
import {
  calendarDay, decideRequest, defaultStatus, listRequests, previewRequest, verifyApprovals,
} from '../services/request-review.js'
import { assertLeaveRequestAllowed } from '../services/leave-workforce.js'

export const requestRoutes: FastifyPluginAsync = async (app) => {
  app.get('/api/admin/requests', {
    preHandler: [app.authenticateAdmin, app.requirePermission('requests:view')],
  }, listRequests)

  const review = [app.authenticateAdmin, app.requirePermission('requests:review')]
  app.get('/api/admin/requests/:id/review', { preHandler: review }, previewRequest)
  app.patch('/api/admin/requests/:id', { preHandler: review }, decideRequest)

  app.get('/api/employee/requests', {
    preHandler: [app.authenticateEmployee],
  }, async (req) => {
    const { data, error } = await getDb()
      .from('attendance_requests')
      .select('*')
      .eq('employee_id', req.employee!.id)
      .order('created_at', { ascending: false })
    if (error) throw error
    return { requests: await verifyApprovals(data ?? []) }
  })

  app.post('/api/employee/requests', {
    preHandler: [app.authenticateEmployee],
  }, async (req, reply) => {
    const schema = z.object({
      request_type: z.enum(['leave', 'half_day', 'ot_claim', 'correction', 'self_mark', 'leave_cancel']),
      date_from: calendarDay,
      date_to: calendarDay.nullish(),
      requested_status: z.string().optional().nullable(),
      ot_hours: z.number().optional().nullable(),
      leave_type_id: z.string().uuid().optional().nullable(),
      leave_days: z.number().optional().nullable(),
      cancels_request_id: z.string().uuid().optional().nullable(),
      reason: z.string().optional().nullable(),
    })
    const parsed = schema.safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() })

    const body = parsed.data
    if (body.date_to && body.date_to < body.date_from) {
      return reply.code(400).send({ error: 'End date must be on or after start date.' })
    }
    const requested_status = body.requested_status?.trim() || defaultStatus[body.request_type]

    if (body.request_type === 'correction' && !requested_status) {
      return reply.code(400).send({ error: 'Correction requires requested_status (e.g. P, A, H)' })
    }

    const emp = req.employee!
    let leaveDays = body.leave_days ?? null
    if (emp.company_id) {
      const allowed = await assertLeaveRequestAllowed({
        companyId: emp.company_id,
        employeeId: emp.id,
        warehouseId: emp.warehouse_id ?? null,
        request_type: body.request_type,
        date_from: body.date_from,
        date_to: body.date_to ?? null,
        leave_type_id: body.leave_type_id,
        leave_days: body.leave_days,
        cancels_request_id: body.cancels_request_id,
      })
      if (!allowed.ok) return reply.code(400).send({ error: allowed.error })
      if (allowed.leave_days != null) leaveDays = allowed.leave_days
    }

    const insertRow: Record<string, unknown> = {
      request_type: body.request_type,
      date_from: body.date_from,
      date_to: body.date_to ?? null,
      requested_status,
      ot_hours: body.ot_hours ?? null,
      leave_type_id: body.leave_type_id ?? null,
      leave_days: leaveDays,
      cancels_request_id: body.cancels_request_id ?? null,
      reason: body.reason ?? null,
      employee_id: emp.id,
      status: 'pending',
    }
    if (emp.company_id) insertRow.company_id = emp.company_id

    const { data, error } = await getDb()
      .from('attendance_requests')
      .insert(insertRow)
      .select('*')
      .single()

    if (error) return reply.code(400).send({ error: error.message })
    return { request: data }
  })
}
