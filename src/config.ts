import 'dotenv/config'
import { z } from 'zod'

const envSchema = z.object({
  PORT: z.coerce.number().default(4000),
  HOST: z.string().default('0.0.0.0'),
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  CORS_ORIGIN: z.string().default('http://localhost:5173'),
  SUPABASE_URL: z.string().optional(),
  SUPABASE_SERVICE_ROLE_KEY: z.string().optional(),
  SUPABASE_JWT_SECRET: z.string().optional(),
  EMP_JWT_SECRET: z.string().min(16).default('dev-emp-jwt-secret-change-me'),
  EMP_JWT_TTL_HOURS: z.coerce.number().default(12),
})

const parsed = envSchema.safeParse(process.env)
if (!parsed.success) {
  console.error(parsed.error.flatten().fieldErrors)
  throw new Error('Invalid environment variables')
}

export const env = parsed.data

if (
  env.NODE_ENV === 'production'
  && (!env.EMP_JWT_SECRET || env.EMP_JWT_SECRET === 'dev-emp-jwt-secret-change-me' || env.EMP_JWT_SECRET.length < 24)
) {
  throw new Error('EMP_JWT_SECRET must be a strong random string in production (min 24 chars)')
}

export function assertDbConfigured(): void {
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) {
    throw new Error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required for DB routes')
  }
}
