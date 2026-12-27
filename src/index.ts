import { buildApp } from './app.js'
import { env } from './config.js'
import { assertTenantSchemaOrThrow } from './lib/schema-guard.js'
import { startInProcessScheduler, stopInProcessScheduler } from './routes/scheduler.js'

const app = await buildApp()

try {
  if (env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY) {
    await assertTenantSchemaOrThrow()
  }
  await app.listen({ port: env.PORT, host: env.HOST })
  app.log.info(`atd-backend listening on ${env.HOST}:${env.PORT}`)
  if (env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY) {
    startInProcessScheduler(app.log)
  }
} catch (err) {
  app.log.error(err)
  process.exit(1)
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    stopInProcessScheduler()
    void app.close().then(() => process.exit(0))
  })
}
