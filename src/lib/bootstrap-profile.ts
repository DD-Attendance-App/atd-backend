import type { SupabaseClient } from '@supabase/supabase-js'

export type BootstrapProfileInput = {
  userId: string
  email: string | null
  displayName: string | null
  phone: string | null
}

export type BootstrapProfileResult =
  | { ok: true; created: boolean; profileId: string }
  | { ok: false; error: string; status: number }

/**
 * Idempotent admin profile provisioning for authenticated Supabase users.
 * Never overwrites an existing row (ignoreDuplicates); always verifies payload.sub owns the row.
 */
export async function ensureAdminUserProfile(
  db: SupabaseClient,
  input: BootstrapProfileInput,
): Promise<BootstrapProfileResult> {
  const { userId, email, displayName, phone } = input

  const { data: existing, error: readBeforeErr } = await db
    .from('user_profiles')
    .select('id')
    .eq('id', userId)
    .maybeSingle()

  if (readBeforeErr) {
    return { ok: false, status: 500, error: readBeforeErr.message }
  }
  if (existing?.id) {
    return { ok: true, created: false, profileId: existing.id }
  }

  const profileRow: Record<string, unknown> = {
    id: userId,
    role: 'admin',
    email,
    display_name: displayName ?? (phone ? `+${phone.replace(/^\+/, '')}` : null),
    is_active: true,
    is_super_admin: false,
  }

  let { error: profileErr } = await db.from('user_profiles').upsert(profileRow, {
    onConflict: 'id',
    ignoreDuplicates: true,
  })

  if (profileErr && /column .* does not exist/i.test(profileErr.message)) {
    const retry = await db.from('user_profiles').upsert(
      { id: userId, role: 'admin' },
      { onConflict: 'id', ignoreDuplicates: true },
    )
    profileErr = retry.error
  }

  if (profileErr && !/duplicate key|unique constraint|23505/i.test(profileErr.message)) {
    return { ok: false, status: 500, error: profileErr.message }
  }

  const { data: after, error: readAfterErr } = await db
    .from('user_profiles')
    .select('id')
    .eq('id', userId)
    .maybeSingle()

  if (readAfterErr) {
    return { ok: false, status: 500, error: readAfterErr.message }
  }
  if (!after?.id || after.id !== userId) {
    return { ok: false, status: 500, error: 'Profile provisioning failed for authenticated user' }
  }

  return { ok: true, created: !existing, profileId: after.id }
}