import { buildApp } from './app.js'
import { env } from './config.js'

const app = await buildApp()

try {
  await app.listen({ port: env.PORT, host: env.HOST })
  app.log.info(`atd-backend listening on ${env.HOST}:${env.PORT}`)
} catch (err) {
  app.log.error(err)
  process.exit(1)
}
