import type { FastifyPluginAsync } from 'fastify'
import { env } from '../config.js'
import { firebasePushStatus } from '../lib/push-fcm.js'
import { runSchedulerTick } from '../services/automation-scheduler.js'

function authorizeCron(req: { headers: Record<string, unknown>; ip?: string }): boolean {
  const secret = env.SCHEDULER_CRON_SECRET
  if (secret) {
    const header = String(req.headers['x-scheduler-secret'] ?? '')
    const auth = String(req.headers.authorization ?? '')
    return header === secret || auth === `Bearer ${secret}`
  }
  // Local/dev only: allow tick without secret so Render wiring can be deferred.
  return env.NODE_ENV !== 'production'
}

export const schedulerRoutes: FastifyPluginAsync = async (app) => {
  app.get('/api/internal/scheduler/status', async () => ({
    scheduler_enabled: env.SCHEDULER_ENABLED,
    interval_ms: env.SCHEDULER_INTERVAL_MS,
    cron_secret_configured: Boolean(env.SCHEDULER_CRON_SECRET),
    firebase: firebasePushStatus(),
  }))

  app.post('/api/internal/scheduler/tick', async (req, reply) => {
    if (!authorizeCron(req)) {
      return reply.code(401).send({ error: 'Invalid or missing scheduler secret' })
    }
    try {
      const summary = await runSchedulerTick()
      return { ok: true, summary }
    } catch (e) {
      return reply.code(500).send({ error: e instanceof Error ? e.message : 'Scheduler tick failed' })
    }
  })
}

let timer: ReturnType<typeof setInterval> | null = null

export function startInProcessScheduler(log: {
  info: (o: unknown, msg?: string) => void
  error: (o: unknown, msg?: string) => void
}) {
  if (!env.SCHEDULER_ENABLED) {
    log.info({}, 'Scheduler disabled (SCHEDULER_ENABLED=false)')
    return
  }
  if (timer) return

  const tick = async () => {
    try {
      const summary = await runSchedulerTick()
      if (summary.claimed_auto_mark || summary.claimed_reminders || summary.errors.length) {
        log.info(summary, 'scheduler tick')
      }
    } catch (e) {
      log.error(e, 'scheduler tick failed')
    }
  }

  setTimeout(() => { void tick() }, 8_000)
  timer = setInterval(() => { void tick() }, env.SCHEDULER_INTERVAL_MS)
  log.info({ interval_ms: env.SCHEDULER_INTERVAL_MS }, 'In-process attendance scheduler started')
}

export function stopInProcessScheduler() {
  if (timer) clearInterval(timer)
  timer = null
}
