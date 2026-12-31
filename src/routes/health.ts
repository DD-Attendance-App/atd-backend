import type { FastifyPluginAsync } from 'fastify'
import { collectReadiness } from '../lib/readiness.js'

export const healthRoutes: FastifyPluginAsync = async (app) => {
  app.get('/health', async () => ({
    ok: true,
    service: 'atd-backend',
    ts: new Date().toISOString(),
  }))

  app.get<{ Querystring: { revision?: string } }>('/health/ready', async (req, reply) => {
    const report = await collectReadiness(req.query.revision ?? null)
    if (!report.ok) {
      return reply.code(503).send(report)
    }
    return report
  })
}