import { getDb } from '../db/supabase.js'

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
  }
  bucketReady = true
}

function safeName(name: string) {
  return name.replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 80) || 'proof'
}

export async function uploadExpenseProof(opts: {
  tripId: string
  kind: 'fund' | 'line'
  filename: string
  mime: string
  buffer: Buffer
}): Promise<{ url: string; name: string }> {
  if (opts.buffer.byteLength > MAX_BYTES) {
    throw new Error('File too large (max 8 MB)')
  }
  const mime = (opts.mime || 'application/octet-stream').toLowerCase()
  if (!ALLOWED.has(mime) && !mime.startsWith('image/')) {
    throw new Error('Only images or PDF proofs are allowed')
  }

  await ensureBucket()
  const db = getDb()
  const clean = safeName(opts.filename)
  const path = `${opts.tripId}/${opts.kind}/${Date.now()}-${clean}`

  const { error } = await db.storage.from(BUCKET).upload(path, opts.buffer, {
    contentType: mime,
    upsert: false,
  })
  if (error) throw new Error(error.message)

  // Private bucket — signed URL (7 days). Re-open via stored path if expired.
  const { data: signed, error: signErr } = await db.storage
    .from(BUCKET)
    .createSignedUrl(path, 60 * 60 * 24 * 7)
  if (signErr || !signed?.signedUrl) {
    // Fallback path marker so UI still has a reference
    return { url: `storage://${BUCKET}/${path}`, name: clean }
  }
  return { url: signed.signedUrl, name: clean }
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
