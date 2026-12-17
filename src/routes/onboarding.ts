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
    }).safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() })

    const admin = req.admin!
    const db = getDb()
    const result = await createOrReuseWorkspace(db, {
      adminUserId: admin.id,
      companyName: parsed.data.company_name,
      siteName: parsed.data.site_name,
      code: parsed.data.code,
    })
    if (!result.ok) {
      return reply.code(result.status).send({ error: result.error })
    }
    return { warehouse: result.warehouse, company_id: result.company_id, reused: result.reused }
  })
}