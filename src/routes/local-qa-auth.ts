import type { FastifyPluginAsync } from 'fastify'
import { SignJWT } from 'jose'
import { z } from 'zod'
import { env } from '../config.js'

/** Local practical QA only — passwords are not stored in the database. */
const QA_ADMIN_ACCOUNTS: Record<string, { password: string; userId: string }> = {
  'admin@qa.local': { password: 'QAAdmin1!', userId: 'f0000000-0000-4000-8000-000000000001' },
  'manager-a@qa.local': { password: 'QAManager1!', userId: 'f0000000-0000-4000-8000-000000000002' },
}

async function signQaAdminToken(sub: string, email: string): Promise<string> {
  if (!env.SUPABASE_JWT_SECRET) throw new Error('SUPABASE_JWT_SECRET required for LOCAL_QA')
  return new SignJWT({
    role: 'authenticated',
    email,
    aud: 'authenticated',
  })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setSubject(sub)
    .setIssuedAt()
    .setExpirationTime('12h')
    .sign(new TextEncoder().encode(env.SUPABASE_JWT_SECRET))
}

export const localQaAuthRoutes: FastifyPluginAsync = async (app) => {
  if (!env.LOCAL_QA) return

  app.post('/api/auth/local-qa/admin-login', {
    config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const parsed = z.object({
      email: z.string().email(),
      password: z.string().min(1),
    }).safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: 'Invalid email or password' })

    const email = parsed.data.email.trim().toLowerCase()
    const account = QA_ADMIN_ACCOUNTS[email]
    if (!account || account.password !== parsed.data.password) {
      return reply.code(401).send({ error: 'Invalid email or password' })
    }

    const access_token = await signQaAdminToken(account.userId, email)
    return {
      access_token,
      token_type: 'bearer',
      expires_in: 43200,
      user: { id: account.userId, email },
    }
  })

  app.get('/api/auth/local-qa/accounts', async () => ({
    admins: Object.keys(QA_ADMIN_ACCOUNTS).map(email => ({ email })),
    employees: [
      { emp_code: 'EA1', company: 'Company A (synthetic)', pin: '1234' },
      { emp_code: 'EB1', company: 'Company B (synthetic)', pin: '5678' },
    ],
  }))
}