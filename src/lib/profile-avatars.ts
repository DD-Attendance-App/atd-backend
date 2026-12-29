import { getDb } from '../db/supabase.js'
import { assertSafeStorageSegment } from './expense-proofs.js'

export const AVATAR_BUCKET = 'profile-avatars'
const MAX_BYTES = 400 * 1024
const MIME = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/webp'])

export function avatarPathForAdmin(userId: string, ext: string) {
  assertSafeStorageSegment(userId, 'user id')
  return `admin/${userId}/avatar.${ext}`
}

export function avatarPathForEmployee(companyId: string, employeeId: string, ext: string) {
  assertSafeStorageSegment(companyId, 'company id')
  assertSafeStorageSegment(employeeId, 'employee id')
  return `c/${companyId}/employees/${employeeId}/avatar.${ext}`
}

export function adminAvatarAllowed(path: string, userId: string) {
  return path === avatarPathForAdmin(userId, 'jpg')
    || path === avatarPathForAdmin(userId, 'png')
    || path === avatarPathForAdmin(userId, 'webp')
}

export function employeeAvatarAllowed(path: string, companyId: string, employeeId: string) {
  return path === avatarPathForEmployee(companyId, employeeId, 'jpg')
    || path === avatarPathForEmployee(companyId, employeeId, 'png')
    || path === avatarPathForEmployee(companyId, employeeId, 'webp')
}

export function extForMime(mime: string) {
  if (mime === 'image/png') return 'png'
  if (mime === 'image/webp') return 'webp'
  return 'jpg'
}

export async function uploadAvatar(opts: {
  path: string
  buffer: Buffer
  mime: string
}) {
  if (!MIME.has(opts.mime.toLowerCase())) throw new Error('Photo must be PNG, JPEG, or WebP.')
  if (opts.buffer.length > MAX_BYTES) throw new Error('Photo must be under 400 KB.')
  if (opts.buffer.length < 32) throw new Error('Photo file is too small.')
  const ready = await avatarBucketReady()
  if (!ready.ok) throw new Error(ready.reason)
  const db = getDb()
  const { error } = await db.storage.from(AVATAR_BUCKET).upload(opts.path, opts.buffer, {
    contentType: opts.mime,
    upsert: true,
  })
  if (error) throw new Error(error.message)
  return opts.path
}

export type AvatarOwner =
  | { kind: 'admin'; userId: string }
  | { kind: 'employee'; companyId: string; employeeId: string }

export function avatarOwnedBy(path: string, owner: AvatarOwner) {
  if (owner.kind === 'admin') return adminAvatarAllowed(path, owner.userId)
  if (!owner.companyId) return false
  return employeeAvatarAllowed(path, owner.companyId, owner.employeeId)
}

export async function avatarBucketReady(): Promise<{ ok: true } | { ok: false; reason: string }> {
  const db = getDb()
  const storage = db.storage as { getBucket?: (id: string) => Promise<{ data: { public?: boolean; file_size_limit?: number | null; allowed_mime_types?: string[] | null } | null; error: { message: string } | null }> }
  if (typeof storage.getBucket !== 'function') {
    return { ok: false, reason: 'Storage is not configured for profile photos.' }
  }
  const { data, error } = await storage.getBucket(AVATAR_BUCKET)
  if (error || !data) return { ok: false, reason: 'Profile photo storage is missing or unavailable.' }
  if (data.public) return { ok: false, reason: 'Profile photo bucket must be private.' }
  if (data.file_size_limit == null || data.file_size_limit > MAX_BYTES) {
    return { ok: false, reason: 'Profile photo bucket size limit is not restricted.' }
  }
  const allowed = data.allowed_mime_types ?? []
  if (!allowed.length || allowed.some(mime => !MIME.has(mime) && mime !== 'image/jpg')) {
    return { ok: false, reason: 'Profile photo bucket allows unexpected file types.' }
  }
  return { ok: true }
}

export async function signedAvatarUrl(
  path: string | null | undefined,
  owner?: AvatarOwner,
): Promise<string | null> {
  if (!path || path.includes('..')) return null
  if (!owner || !avatarOwnedBy(path, owner)) return null
  const ready = await avatarBucketReady()
  if (!ready.ok) return null
  const { data } = await getDb().storage.from(AVATAR_BUCKET).createSignedUrl(path, 3600)
  return data?.signedUrl ?? null
}

export async function removeAvatarObject(path: string | null | undefined) {
  if (!path) return
  await getDb().storage.from(AVATAR_BUCKET).remove([path])
}

export function googleAvatarFromMetadata(meta: Record<string, unknown> | null | undefined): string | null {
  if (!meta) return null
  const raw = meta.avatar_url ?? meta.picture
  if (typeof raw !== 'string' || !/^https:\/\//i.test(raw)) return null
  return raw
}

export function missingAvatarColumn(message: string) {
  return /avatar_storage_path|column .* does not exist/i.test(message)
}