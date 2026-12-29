import { readFileSync } from 'node:fs'
import { env } from '../config.js'
import { redactSecrets } from './redact-secrets.js'

type Messaging = {
  sendEach: (messages: Array<{
    token: string
    notification?: { title: string; body: string }
    data?: Record<string, string>
    android?: { priority: string }
  }>) => Promise<{ successCount: number; failureCount: number; responses: Array<{ error?: { code?: string } }> }>
}

let messaging: Messaging | null | undefined
let initError: string | null = null

function loadServiceAccount(): Record<string, unknown> | null {
  if (env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim()) {
    try {
      return JSON.parse(env.FIREBASE_SERVICE_ACCOUNT_JSON) as Record<string, unknown>
    } catch {
      initError = 'FIREBASE_SERVICE_ACCOUNT_JSON is not valid JSON'
      return null
    }
  }
  if (env.FIREBASE_SERVICE_ACCOUNT_PATH?.trim()) {
    try {
      const raw = readFileSync(env.FIREBASE_SERVICE_ACCOUNT_PATH, 'utf8')
      return JSON.parse(raw) as Record<string, unknown>
    } catch (e) {
      initError = redactSecrets(e instanceof Error ? e.message : 'Failed to read FIREBASE_SERVICE_ACCOUNT_PATH')
      return null
    }
  }
  initError = 'Firebase Admin not configured (set FIREBASE_SERVICE_ACCOUNT_JSON or FIREBASE_SERVICE_ACCOUNT_PATH)'
  return null
}

async function getMessaging(): Promise<Messaging | null> {
  if (messaging !== undefined) return messaging
  const account = loadServiceAccount()
  if (!account) {
    messaging = null
    return null
  }
  try {
    const appMod = await import('firebase-admin/app')
    const msgMod = await import('firebase-admin/messaging')
    if (!appMod.getApps().length) {
      appMod.initializeApp({
        credential: appMod.cert(account as Parameters<typeof appMod.cert>[0]),
      })
    }
    messaging = msgMod.getMessaging() as unknown as Messaging
    initError = null
    return messaging
  } catch (e) {
    initError = e instanceof Error ? e.message : 'firebase-admin init failed'
    messaging = null
    return null
  }
}

export function firebasePushStatus(): { configured: boolean; error: string | null } {
  if (messaging) return { configured: true, error: null }
  if (messaging === null) return { configured: false, error: initError }
  const account = !!(env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim() || env.FIREBASE_SERVICE_ACCOUNT_PATH?.trim())
  return { configured: account, error: account ? null : initError }
}

export async function sendFcmV1(input: {
  tokens: string[]
  title: string
  body: string
  data?: Record<string, unknown>
}): Promise<{
  sent: number
  failed: number
  skipped: boolean
  reason?: string
  invalidTokens: string[]
  outcomes: Array<{ token: string; ok: boolean; invalid: boolean }>
}> {
  const unique = [...new Set(input.tokens.filter(Boolean))]
  if (!unique.length) {
    return { sent: 0, failed: 0, skipped: true, reason: 'no tokens', invalidTokens: [], outcomes: [] }
  }

  const msg = await getMessaging()
  if (!msg) {
    return {
      sent: 0, failed: 0, skipped: true, reason: initError ?? 'FCM not configured',
      invalidTokens: [], outcomes: unique.map(token => ({ token, ok: false, invalid: false })),
    }
  }

  const data = Object.fromEntries(
    Object.entries(input.data ?? {}).map(([k, v]) => [k, String(v)]),
  )

  let sent = 0
  let failed = 0
  const invalidTokens: string[] = []
  const outcomes = new Map<string, { token: string; ok: boolean; invalid: boolean }>()
  const permanent = new Set(['messaging/registration-token-not-registered', 'messaging/invalid-registration-token'])
  for (let i = 0; i < unique.length; i += 500) {
    const slice = unique.slice(i, i + 500)
    const messages = slice.map(token => ({
      token,
      notification: { title: input.title, body: input.body },
      data,
      android: { priority: 'high' },
    }))
    const res = await msg.sendEach(messages)
    sent += res.successCount
    failed += res.failureCount
    res.responses.forEach((item, index) => {
      const token = slice[index]
      const invalid = Boolean(item.error?.code && permanent.has(item.error.code))
      if (invalid) invalidTokens.push(token)
      outcomes.set(token, { token, ok: !item.error, invalid })
    })
    // Retry only explicit transient failures, never an uncertain or accepted delivery.
    const retry = messages.filter((_, index) => {
      const code = res.responses[index]?.error?.code
      return code === 'messaging/server-unavailable' || code === 'messaging/internal-error'
    })
    if (retry.length) {
      const again = await msg.sendEach(retry).catch(() => null)
      if (again) {
        sent += again.successCount
        failed -= again.successCount
        again.responses.forEach((item, index) => {
          const token = retry[index].token
          const invalid = Boolean(item.error?.code && permanent.has(item.error.code))
          if (invalid) invalidTokens.push(token)
          outcomes.set(token, { token, ok: !item.error, invalid })
        })
      }
    }
  }
  return {
    sent,
    failed,
    skipped: false,
    invalidTokens: [...new Set(invalidTokens)],
    outcomes: unique.map(token => outcomes.get(token) ?? { token, ok: false, invalid: false }),
  }
}
