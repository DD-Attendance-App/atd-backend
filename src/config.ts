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
  /** Public self-serve signup → bootstrap-profile. Keep false until tenant isolation tests pass. */
  PUBLIC_REGISTRATION: z
    .string()
    .default('false')
    .transform(v => /^(1|true|yes)$/i.test(v.trim())),
  /** Local/staging only: allow bootstrap-profile without PUBLIC_REGISTRATION. Never enable in production. */
  DEV_REGISTRATION: z
    .string()
    .default('false')
    .transform(v => /^(1|true|yes)$/i.test(v.trim())),
  AUTH_PHONE_ENABLED: z
    .string()
    .default('false')
    .transform(v => /^(1|true|yes)$/i.test(v.trim())),
  /** Hide sign-up UI via /api/auth/capabilities (bootstrap still allows authenticated new users). */
  BLOCK_SIGNUP_UI: z
    .string()
    .default('false')
    .transform(v => /^(1|true|yes)$/i.test(v.trim())),
  /** Legacy kill-switch: block bootstrap-profile unless registrationAllowed(). */
  BLOCK_SELF_SERVE_BOOTSTRAP: z
    .string()
    .default('false')
    .transform(v => /^(1|true|yes)$/i.test(v.trim())),
  /**
   * After companies migration is applied and verified, set true.
   * Fail-closed: missing company_members / invalid membership / DB errors → 403/500, never unrestricted.
   * false = P0 warehouse-scoped legacy (safe to deploy without migration).
   */
  TENANT_MODE: z
    .string()
    .default('false')
    .transform(v => /^(1|true|yes)$/i.test(v.trim())),
  /** Firebase Admin service account JSON (preferred on Render). */
  FIREBASE_SERVICE_ACCOUNT_JSON: z.string().optional(),
  /** Or path to service-account JSON file (local/dev). */
  FIREBASE_SERVICE_ACCOUNT_PATH: z.string().optional(),
  /** In-process scheduler tick (Render web service). */
  SCHEDULER_ENABLED: z
    .string()
    .default('true')
    .transform(v => /^(1|true|yes)$/i.test(v.trim())),
  SCHEDULER_INTERVAL_MS: z.coerce.number().int().min(15_000).max(900_000).default(60_000),
  /** Shared secret for Render Cron → POST /api/internal/scheduler/tick */
  SCHEDULER_CRON_SECRET: z.string().optional(),
  /**
   * Require verified AAL2 on privileged platform routes.
   * Local default on. Production deploy still needs owner approval.
   */
  PLATFORM_MFA_REQUIRED: z
    .string()
    .default('true')
    .transform(v => /^(1|true|yes)$/i.test(v.trim())),
  /** Git commit SHA for the active release (injected at deploy; not a secret). */
  DEPLOY_REVISION: z.string().optional(),
  /**
   * Trust X-Forwarded-For only from loopback (same-host Nginx on Oracle).
   * Leave false on Render and direct client access — preserves current rate-limit identity.
   */
  TRUST_PROXY_LOOPBACK: z
    .string()
    .default('false')
    .transform(v => /^(1|true|yes)$/i.test(v.trim())),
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

if (env.NODE_ENV === 'production' && env.DEV_REGISTRATION) {
  throw new Error('DEV_REGISTRATION cannot be enabled in production')
}

export function assertDbConfigured(): void {
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) {
    throw new Error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required for DB routes')
  }
}
