import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { assertDbConfigured, env } from '../config.js'

let client: SupabaseClient | null = null

export function getDb(): SupabaseClient {
  assertDbConfigured()
  if (!client) {
    client = createClient(env.SUPABASE_URL!, env.SUPABASE_SERVICE_ROLE_KEY!, {
      auth: { persistSession: false, autoRefreshToken: false },
    })
  }
  return client
}
