import { buildApp } from './app.js'
import { env } from './config.js'
import { assertTenantSchemaOrThrow } from './lib/schema-guard.js'

const app = await buildApp()

try {
  if (env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY) {
    await assertTenantSchemaOrThrow()
  }
  await app.listen({ port: env.PORT, host: env.HOST })
  app.log.info(`atd-backend listening on ${env.HOST}:${env.PORT}`)
} catch (err) {
  app.log.error(err)
  process.exit(1)
}
