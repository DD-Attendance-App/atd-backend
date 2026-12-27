import { getDb } from '../db/supabase.js'
import { sendFcmV1 } from '../lib/push-fcm.js'

export async function createNotificationsForAdmins(input: {
  companyId: string
  type: string
  title: string
  body: string
  payload?: Record<string, unknown>
}): Promise<number> {
  const db = getDb()
  const { data: members, error } = await db
    .from('company_members')
    .select('user_id, role')
    .eq('company_id', input.companyId)
    .eq('is_active', true)
    .in('role', ['owner', 'admin', 'manager', 'hr_manager'])

  if (error || !members?.length) return 0

  const rows = members.map(m => ({
    company_id: input.companyId,
    audience: 'admin' as const,
    user_id: m.user_id,
    employee_id: null,
    type: input.type,
    title: input.title,
    body: input.body,
    payload: input.payload ?? {},
  }))

  const { error: insErr, data: inserted } = await db
    .from('app_notifications')
    .insert(rows)
    .select('id')

  if (insErr) {
    if (/does not exist|schema cache/i.test(insErr.message)) return 0
    throw new Error(insErr.message)
  }

  for (const m of members) {
    await enqueuePush({
      companyId: input.companyId,
      audience: 'admin',
      userId: m.user_id,
      title: input.title,
      body: input.body,
      data: { type: input.type, ...(input.payload ?? {}) },
    })
  }

  return inserted?.length ?? rows.length
}

export async function notifyEmployee(input: {
  companyId: string
  employeeId: string
  type: string
  title: string
  body: string
  payload?: Record<string, unknown>
  push?: boolean
}): Promise<void> {
  const db = getDb()
  const { error } = await db.from('app_notifications').insert({
    company_id: input.companyId,
    audience: 'employee',
    user_id: null,
    employee_id: input.employeeId,
    type: input.type,
    title: input.title,
    body: input.body,
    payload: input.payload ?? {},
  })
  if (error && !/does not exist|schema cache/i.test(error.message)) {
    throw new Error(error.message)
  }
  if (input.push) {
    await enqueuePush({
      companyId: input.companyId,
      audience: 'employee',
      employeeId: input.employeeId,
      title: input.title,
      body: input.body,
      data: { type: input.type, ...(input.payload ?? {}) },
    })
  }
}

async function enqueuePush(input: {
  companyId: string
  audience: 'admin' | 'employee'
  userId?: string
  employeeId?: string
  title: string
  body: string
  data: Record<string, unknown>
}) {
  const db = getDb()
  let q = db.from('push_devices').select('token, platform').eq('company_id', input.companyId).eq('audience', input.audience)
  if (input.audience === 'admin' && input.userId) q = q.eq('user_id', input.userId)
  if (input.audience === 'employee' && input.employeeId) q = q.eq('employee_id', input.employeeId)
  const { data: devices, error } = await q
  if (error || !devices?.length) return

  await sendFcmV1({
    tokens: devices.map(d => d.token),
    title: input.title,
    body: input.body,
    data: input.data,
  })
}

export async function registerPushDevice(input: {
  companyId: string
  audience: 'admin' | 'employee'
  userId?: string | null
  employeeId?: string | null
  token: string
  platform?: string
}) {
  const db = getDb()
  const row = {
    company_id: input.companyId,
    audience: input.audience,
    user_id: input.audience === 'admin' ? input.userId : null,
    employee_id: input.audience === 'employee' ? input.employeeId : null,
    token: input.token,
    platform: input.platform ?? 'android',
    updated_at: new Date().toISOString(),
  }
  const { error } = await db.from('push_devices').upsert(row, { onConflict: 'token' })
  if (error) {
    if (/does not exist|schema cache/i.test(error.message)) {
      return { ok: false as const, error: 'Push devices table missing — apply v10 migration.' }
    }
    return { ok: false as const, error: error.message }
  }
  return { ok: true as const }
}
