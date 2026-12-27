import { readFileSync } from 'node:fs'
import { env } from '../config.js'
import { redactSecrets } from './redact-secrets.js'

type Messaging = {
  sendEach: (messages: Array<{
    token: string
    notification?: { title: string; body: string }
    data?: Record<string, string>
    android?: { priority: string }
  }>) => Promise<{ successCount: number; failureCount: number }>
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
}): Promise<{ sent: number; failed: number; skipped: boolean; reason?: string }> {
  const unique = [...new Set(input.tokens.filter(Boolean))]
  if (!unique.length) return { sent: 0, failed: 0, skipped: true, reason: 'no tokens' }

  const msg = await getMessaging()
  if (!msg) {
    return { sent: 0, failed: 0, skipped: true, reason: initError ?? 'FCM not configured' }
  }

  const data = Object.fromEntries(
    Object.entries(input.data ?? {}).map(([k, v]) => [k, String(v)]),
  )

  let sent = 0
  let failed = 0
  for (let i = 0; i < unique.length; i += 500) {
    const slice = unique.slice(i, i + 500)
    const res = await msg.sendEach(slice.map(token => ({
      token,
      notification: { title: input.title, body: input.body },
      data,
      android: { priority: 'high' },
    })))
    sent += res.successCount
    failed += res.failureCount
  }
  return { sent, failed, skipped: false }
}
