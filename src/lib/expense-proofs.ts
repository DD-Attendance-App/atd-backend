import { getDb } from '../db/supabase.js'
import { env } from '../config.js'

const BUCKET = 'expense-proofs'
const MAX_BYTES = 8 * 1024 * 1024 // 8 MB
const ALLOWED = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/gif',
  'application/pdf',
])

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

let bucketReady = false

async function ensureBucket() {
  if (bucketReady) return
  const db = getDb()
  const { data: buckets } = await db.storage.listBuckets()
  const exists = (buckets ?? []).some(b => b.name === BUCKET)
  if (!exists) {
    const { error } = await db.storage.createBucket(BUCKET, {
      public: false,
      fileSizeLimit: MAX_BYTES,
      allowedMimeTypes: [...ALLOWED],
    })
    if (error && !/already exists|duplicate/i.test(error.message)) {
      throw new Error(`Storage bucket setup failed: ${error.message}`)
    }
  } else {
    // Ensure private
    await db.storage.updateBucket(BUCKET, { public: false, fileSizeLimit: MAX_BYTES })
  }
  bucketReady = true
}

function safeName(name: string) {
  return name.replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 80) || 'proof'
}

/** Reject path traversal / injection in ids used for storage keys (P1-C12). */
export function assertSafeStorageSegment(value: string, label: string) {
  if (!value || value.includes('..') || value.includes('/') || value.includes('\\')) {
    throw new Error(`Invalid ${label} for storage path`)
  }
  if (!UUID_RE.test(value)) {
    throw new Error(`Invalid ${label} for storage path`)
  }
}

export function buildExpenseProofPath(opts: {
  companyId: string
  tripId: string
  kind: 'fund' | 'line'
  filename: string
}): string {
  assertSafeStorageSegment(opts.companyId, 'companyId')
  assertSafeStorageSegment(opts.tripId, 'tripId')
  const clean = safeName(opts.filename)
  return `c/${opts.companyId}/${opts.tripId}/${opts.kind}/${Date.now()}-${clean}`
}

/** True if object path is allowed for the given company (tenant prefix or legacy+authz). */
export function storagePathAllowedForCompany(path: string, companyId: string): boolean {
  assertSafeStorageSegment(companyId, 'companyId')
  if (path.includes('..')) return false
  const tenantPrefix = `c/${companyId}/`
  if (path.startsWith(tenantPrefix)) return true
  // Legacy objects (no tenant prefix) — only via backend after trip-level authz; not cross-company by path alone
  if (!path.startsWith('c/')) return true
  return false
}

export async function uploadExpenseProof(opts: {
  tripId: string
  kind: 'fund' | 'line'
  filename: string
  mime: string
  buffer: Buffer
  companyId?: string | null
}): Promise<{ url: string; path: string; name: string }> {
  if (opts.buffer.byteLength > MAX_BYTES) {
    throw new Error('File too large (max 8 MB)')
  }
  const mime = (opts.mime || 'application/octet-stream').toLowerCase()
  if (!ALLOWED.has(mime) && !mime.startsWith('image/')) {
    throw new Error('Only images or PDF proofs are allowed')
  }

  if (!opts.companyId) {
    if (env.TENANT_MODE) {
      throw new Error('companyId required for expense proof upload under TENANT_MODE')
    }
    // Legacy P0 only: no tenant prefix (migrate objects later)
    assertSafeStorageSegment(opts.tripId, 'tripId')
    await ensureBucket()
    const db = getDb()
    const clean = safeName(opts.filename)
    const path = `legacy/${opts.tripId}/${opts.kind}/${Date.now()}-${clean}`
    const { error } = await db.storage.from(BUCKET).upload(path, opts.buffer, {
      contentType: mime,
      upsert: false,
    })
    if (error) throw new Error(error.message)
    const { data: signed } = await db.storage.from(BUCKET).createSignedUrl(path, 3600)
    return { url: signed?.signedUrl ?? `storage://${BUCKET}/${path}`, path, name: clean }
  }

  await ensureBucket()
  const db = getDb()
  const clean = safeName(opts.filename)
  const path = buildExpenseProofPath({
    companyId: opts.companyId,
    tripId: opts.tripId,
    kind: opts.kind,
    filename: opts.filename,
  })

  const { error } = await db.storage.from(BUCKET).upload(path, opts.buffer, {
    contentType: mime,
    upsert: false,
  })
  if (error) throw new Error(error.message)

  const { data: signed, error: signErr } = await db.storage
    .from(BUCKET)
    .createSignedUrl(path, 60 * 60) // 1 hour — re-issue via authorized endpoint
  if (signErr || !signed?.signedUrl) {
    return { url: `storage://${BUCKET}/${path}`, path, name: clean }
  }
  return { url: signed.signedUrl, path, name: clean }
}

export async function createAuthorizedProofUrl(opts: {
  path: string
  companyId: string
  expiresSec?: number
}): Promise<string> {
  if (!storagePathAllowedForCompany(opts.path, opts.companyId)) {
    throw new Error('Forbidden — storage object outside company scope')
  }
  await ensureBucket()
  const db = getDb()
  const { data, error } = await db.storage
    .from(BUCKET)
    .createSignedUrl(opts.path, opts.expiresSec ?? 3600)
  if (error || !data?.signedUrl) throw new Error(error?.message || 'Signed URL failed')
  return data.signedUrl
}

export async function deleteExpenseProof(opts: {
  path: string
  companyId: string
}): Promise<void> {
  if (!storagePathAllowedForCompany(opts.path, opts.companyId)) {
    throw new Error('Forbidden — storage object outside company scope')
  }
  await ensureBucket()
  const db = getDb()
  const { error } = await db.storage.from(BUCKET).remove([opts.path])
  if (error) throw new Error(error.message)
}

export async function readMultipartFile(part: {
  filename?: string
  mimetype?: string
  toBuffer: () => Promise<Buffer>
}) {
  const buffer = await part.toBuffer()
  return {
    filename: part.filename || 'upload.bin',
    mime: part.mimetype || 'application/octet-stream',
    buffer,
  }
}
