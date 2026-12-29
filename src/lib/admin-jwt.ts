import { createRemoteJWKSet, jwtVerify, type JWTPayload } from 'jose'
import { env } from '../config.js'

export type AdminTokenPayload = JWTPayload & {
  sub: string
  email?: string
  role?: string
  aal?: string
}

let jwks: ReturnType<typeof createRemoteJWKSet> | null = null

function getJwks() {
  if (!env.SUPABASE_URL) throw new Error('SUPABASE_URL required')
  if (!jwks) {
    jwks = createRemoteJWKSet(new URL(`${env.SUPABASE_URL}/auth/v1/.well-known/jwks.json`))
  }
  return jwks
}

/** Verify Supabase access token (JWKS preferred; HS256 secret fallback). */
export async function verifyAdminToken(token: string): Promise<AdminTokenPayload> {
  try {
    const { payload } = await jwtVerify(token, getJwks())
    if (!payload.sub) throw new Error('Missing sub')
    return payload as AdminTokenPayload
  } catch {
    if (!env.SUPABASE_JWT_SECRET) throw new Error('Invalid admin token')
    const { payload } = await jwtVerify(
      token,
      new TextEncoder().encode(env.SUPABASE_JWT_SECRET),
      { algorithms: ['HS256'] },
    )
    if (!payload.sub) throw new Error('Missing sub')
    return payload as AdminTokenPayload
  }
}
