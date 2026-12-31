import Fastify from 'fastify'
import cors from '@fastify/cors'
import rateLimit from '@fastify/rate-limit'
import { env } from './config.js'
import { resolveTrustProxy } from './lib/trusted-proxy.js'
import { authPlugin } from './plugins/auth.js'
import { healthRoutes } from './routes/health.js'
import { authRoutes } from './routes/auth.js'
import { employeeRoutes } from './routes/employees.js'
import { attendanceRoutes } from './routes/attendance.js'
import { salaryRoutes } from './routes/salary.js'
import { advanceRoutes } from './routes/advances.js'
import { requestRoutes } from './routes/requests.js'
import { employeePortalRoutes } from './routes/employee-portal.js'
import { dashboardRoutes } from './routes/dashboard.js'
import { reportRoutes } from './routes/reports.js'
import { warehouseRoutes } from './routes/warehouses.js'
import { teamRoutes } from './routes/team.js'
import { employeeHistoryRoutes } from './routes/employee-history.js'
import { expenseRoutes } from './routes/expenses.js'
import { onboardingRoutes } from './routes/onboarding.js'
import { platformRoutes } from './routes/platform.js'
import { workspaceRoutes } from './routes/workspaces.js'
import { attendanceAutomationRoutes } from './routes/attendance-automation.js'
import { schedulerRoutes } from './routes/scheduler.js'
import { workforceRoutes } from './routes/workforce.js'
import { payrollAdminRoutes } from './routes/payroll-admin.js'
import { profileAvatarRoutes } from './routes/profile-avatars.js'

export async function buildApp() {
  const app = Fastify({
    logger: env.NODE_ENV !== 'test',
    trustProxy: resolveTrustProxy(env.TRUST_PROXY_LOOPBACK),
  })

  await app.register(cors, {
    origin: env.CORS_ORIGIN.split(',').map(s => s.trim()),
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Company-Id'],
  })

  await app.register(rateLimit, {
    max: 300,
    timeWindow: '1 minute',
  })

  await app.register(authPlugin)

  await app.register(healthRoutes)
  await app.register(authRoutes)
  await app.register(profileAvatarRoutes)
  await app.register(dashboardRoutes)
  await app.register(reportRoutes)
  await app.register(warehouseRoutes)
  await app.register(workspaceRoutes)
  await app.register(teamRoutes)
  await app.register(employeeRoutes)
  await app.register(attendanceRoutes)
  await app.register(attendanceAutomationRoutes)
  await app.register(schedulerRoutes)
  await app.register(workforceRoutes)
  await app.register(salaryRoutes)
  await app.register(payrollAdminRoutes)
  await app.register(advanceRoutes)
  await app.register(requestRoutes)
  await app.register(employeeHistoryRoutes)
  await app.register(expenseRoutes)
  await app.register(employeePortalRoutes)
  await app.register(onboardingRoutes)
  await app.register(platformRoutes)

  app.setErrorHandler((err, _req, reply) => {
    app.log.error(err)
    const status = typeof err === 'object' && err && 'statusCode' in err
      ? Number((err as { statusCode?: number }).statusCode) || 500
      : 500
    const isProd = env.NODE_ENV === 'production'
    const message = err instanceof Error ? err.message : 'Server error'
    // Keep intentional operational messages (e.g. salary load failures); hide raw DB/SQL dumps.
    const looksInternal = /PGRST|column .+ does not exist|relation .+ does not exist|ECONNREFUSED|permission denied for/i.test(message)
    reply.code(status).send({
      error: isProd && status >= 500 && looksInternal ? 'Server error' : message,
    })
  })

  return app
}
