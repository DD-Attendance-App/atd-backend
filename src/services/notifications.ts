import { getDb } from '../db/supabase.js'
import { sendFcmV1 } from '../lib/push-fcm.js'

type PushStats = { sent: number; failed: number; skipped: number }
type Delivery = { reminderDate?: string; pushStats?: PushStats }

function adminReminderKey(
  companyId: string,
  userId: string,
  warehouseId: string | null | undefined,
  type: string,
  reminderDate: string,
) {
  return `${companyId}:admin:${userId}:${warehouseId ?? ''}:${type}:${reminderDate}`
}

export async function createNotificationsForAdmins(input: {
  companyId: string
  type: string
  title: string
  body: string
  payload?: Record<string, unknown>
  warehouseId?: string | null
} & Delivery): Promise<number> {
  const db = getDb()
  const { data: members, error } = await db
    .from('company_members')
    .select('user_id, role')
    .eq('company_id', input.companyId)
    .eq('is_active', true)
    .in('role', ['owner', 'admin', 'manager', 'hr_manager'])

  if (error || !members) throw new Error('Could not verify recipients')
  if (!members.length) return 0
  let recipients = members
  if (input.warehouseId) {
    const assigned = await db.from('warehouse_members').select('user_id').eq('warehouse_id', input.warehouseId)
      .in('user_id', members.map(m => m.user_id))
    if (assigned.error || !assigned.data) throw new Error('Could not verify site recipients')
    recipients = members.filter(m => assigned.data.some(a => a.user_id === m.user_id))
  }
  if (!recipients.length) return 0

  const rows = recipients.map(m => ({
    company_id: input.companyId,
    audience: 'admin' as const,
    user_id: m.user_id,
    ...(input.reminderDate && { reminder_key: adminReminderKey(input.companyId, m.user_id, input.warehouseId, input.type, input.reminderDate) }),
    employee_id: null,
    type: input.type,
    title: input.title,
    body: input.body,
    payload: input.payload ?? {},
  }))

  const query = db.from('app_notifications')
  const { error: insErr, data: inserted } = await (input.reminderDate
    ? query.upsert(rows, { onConflict: 'reminder_key', ignoreDuplicates: true })
    : query.insert(rows)).select('user_id')
  if (insErr || !inserted) {
    if (insErr && /reminder_key/i.test(insErr.message)) throw new Error('Reminder storage requires the v14 migration.')
    throw new Error('Notification storage failed')
  }
  const pushTargets = input.reminderDate
    ? recipients.map(m => ({ user_id: m.user_id }))
    : inserted
  for (const m of pushTargets) {
    await enqueuePush({
      pushStats: input.pushStats,
      companyId: input.companyId,
      audience: 'admin',
      userId: m.user_id,
      title: input.title,
      body: input.body,
      data: {
        type: input.type,
        ...(input.payload ?? {}),
        ...(input.reminderDate && {
          reminder_key: adminReminderKey(input.companyId, m.user_id, input.warehouseId, input.type, input.reminderDate),
        }),
      },
    })
  }

  return inserted.length
}

export async function notifyEmployee(input: {
  companyId: string
  employeeId: string
  type: string
  title: string
  body: string
  payload?: Record<string, unknown>
  push?: boolean
} & Delivery): Promise<number> {
  const db = getDb()
  const row = {
    ...(input.reminderDate && { reminder_key: `${input.companyId}:employee:${input.employeeId}:${input.type}:${input.reminderDate}` }),
    company_id: input.companyId,
    audience: 'employee',
    user_id: null,
    employee_id: input.employeeId,
    type: input.type,
    title: input.title,
    body: input.body,
    payload: input.payload ?? {},
  }
  const query = db.from('app_notifications')
  const { error, data } = await (input.reminderDate
    ? query.upsert(row, { onConflict: 'reminder_key', ignoreDuplicates: true })
    : query.insert(row)).select('id')
  if (error || !data) {
    if (error && /reminder_key/i.test(error.message)) throw new Error('Reminder storage requires the v14 migration.')
    throw new Error('Notification storage failed')
  }
  if (!data.length) {
    if (input.reminderDate && input.push) {
      await enqueuePush({
        pushStats: input.pushStats,
        companyId: input.companyId,
        audience: 'employee',
        employeeId: input.employeeId,
        title: input.title,
        body: input.body,
        data: {
          type: input.type,
          ...(input.payload ?? {}),
          reminder_key: `${input.companyId}:employee:${input.employeeId}:${input.type}:${input.reminderDate}`,
        },
      })
    }
    return 0
  }
  if (input.push) {
    await enqueuePush({
      pushStats: input.pushStats,
      companyId: input.companyId,
      audience: 'employee',
      employeeId: input.employeeId,
      title: input.title,
      body: input.body,
      data: {
        type: input.type,
        ...(input.payload ?? {}),
        ...(input.reminderDate && {
          reminder_key: `${input.companyId}:employee:${input.employeeId}:${input.type}:${input.reminderDate}`,
        }),
      },
    })
  }
  return 1
}

async function enqueuePush(input: {
  companyId: string
  audience: 'admin' | 'employee'
  userId?: string
  employeeId?: string
  title: string
  body: string
  data: Record<string, unknown>
  pushStats?: PushStats
}) {
  const db = getDb()
  let q = db.from('push_devices').select('token, platform').eq('company_id', input.companyId).eq('audience', input.audience)
  if (input.audience === 'admin' && input.userId) q = q.eq('user_id', input.userId)
  if (input.audience === 'employee' && input.employeeId) q = q.eq('employee_id', input.employeeId)
  const { data: devices, error } = await q
  if (error || !devices?.length) {
    if (input.pushStats) input.pushStats[error ? 'failed' : 'skipped']++
    return
  }

  const reminderKey = typeof input.data.reminder_key === 'string' ? input.data.reminder_key : null
  const pending: Array<{ token: string; platform?: string | null }> = []
  for (const device of devices) {
    if (reminderKey) {
      const existing = await db.from('notification_deliveries')
        .select('status')
        .eq('company_id', input.companyId)
        .eq('reminder_key', reminderKey)
        .eq('device_token', device.token)
        .maybeSingle()
      if (existing.error && /does not exist|schema cache/i.test(existing.error.message)) {
        pending.push(device)
        continue
      }
      if (!existing.error && existing.data?.status === 'sent') {
        if (input.pushStats) input.pushStats.skipped++
        continue
      }
      await db.from('notification_deliveries').upsert({
        company_id: input.companyId,
        reminder_key: reminderKey,
        audience: input.audience,
        user_id: input.userId ?? null,
        employee_id: input.employeeId ?? null,
        device_token: device.token,
        status: 'pending',
        claimed_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      }, { onConflict: 'company_id,reminder_key,device_token' })
    }
    pending.push(device)
  }
  if (!pending.length) return

  const result = await sendFcmV1({
    tokens: pending.map(d => d.token),
    title: input.title,
    body: input.body,
    data: { ...input.data, company_id: input.companyId, audience: input.audience, recipient: input.userId ?? input.employeeId },
  }).catch(() => ({
    sent: 0,
    failed: pending.length,
    skipped: false,
    invalidTokens: [] as string[],
    outcomes: pending.map(d => ({ token: d.token, ok: false, invalid: false })),
  }))
  if (input.pushStats) {
    input.pushStats.sent += result.sent
    if (result.skipped) input.pushStats.failed += pending.length
    else input.pushStats.failed += result.failed
  }
  const invalid = new Set(result.invalidTokens ?? [])
  if (reminderKey) {
    for (const device of pending) {
      const outcome = result.outcomes?.find(item => item.token === device.token)
      const status = invalid.has(device.token)
        ? 'invalid'
        : result.skipped
          ? 'failed'
          : outcome?.ok
            ? 'sent'
            : 'failed'
      await db.from('notification_deliveries').update({
        status: result.skipped ? 'failed' : status,
        attempt_count: 1,
        sent_at: status === 'sent' ? new Date().toISOString() : null,
        last_error: status === 'sent' ? null : 'delivery_failed',
        updated_at: new Date().toISOString(),
      }).eq('company_id', input.companyId).eq('reminder_key', reminderKey).eq('device_token', device.token)
    }
  }
  if (invalid.size) {
    await db.from('push_devices').delete().eq('company_id', input.companyId).in('token', [...invalid])
  }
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
