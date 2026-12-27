import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { assertDbConfigured, env } from '../config.js'

let client: SupabaseClient | null = null

function localQaPostgrestFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const raw = typeof input === 'string'
    ? input
    : input instanceof URL
      ? input.href
      : input.url
  const rewritten = raw.replace(/\/rest\/v1(\/|$)/, '/')
  return fetch(rewritten, init)
}

export function getDb(): SupabaseClient {
  assertDbConfigured()
  if (!client) {
    client = createClient(env.SUPABASE_URL!, env.SUPABASE_SERVICE_ROLE_KEY!, {
      auth: { persistSession: false, autoRefreshToken: false },
      ...(env.LOCAL_QA ? { global: { fetch: localQaPostgrestFetch } } : {}),
    })
  }
  return client
}
