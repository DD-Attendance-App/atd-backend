import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import { getDb } from '../db/supabase.js'
import { createOrReuseWorkspace } from '../lib/workspace-onboarding.js'

export const onboardingRoutes: FastifyPluginAsync = async (app) => {
  app.post('/api/admin/onboarding/workspace', {
    preHandler: [app.authenticateAdmin],
  }, async (req, reply) => {
    const parsed = z.object({
      company_name: z.string().min(1).max(120),
      site_name: z.string().min(1).max(80),
      code: z.string().min(1).max(12),
      weekly_off_weekday: z.number().int().min(0).max(6).optional(),
      salary_working_days: z.number().int().min(1).max(31).optional(),
      timezone: z.string().min(1).max(64).optional(),
      seed_india_holidays: z.boolean().optional(),
      self_attendance_enabled: z.boolean().optional(),
      check_in_enabled: z.boolean().optional(),
    }).safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: 'Check the submitted values.' })

    const admin = req.admin!
    const db = getDb()
    const result = await createOrReuseWorkspace(db, {
      adminUserId: admin.id,
      companyName: parsed.data.company_name,
      siteName: parsed.data.site_name,
      code: parsed.data.code,
      weeklyOffWeekday: parsed.data.weekly_off_weekday,
      salaryWorkingDays: parsed.data.salary_working_days,
      timezone: parsed.data.timezone,
      seedIndiaHolidays: parsed.data.seed_india_holidays,
      selfAttendanceEnabled: parsed.data.self_attendance_enabled,
      checkInEnabled: parsed.data.check_in_enabled,
    })
    if (!result.ok) {
      return reply.code(result.status).send({ error: result.error })
    }
    return { warehouse: result.warehouse, company_id: result.company_id, reused: result.reused }
  })
}
