import { beforeEach, describe, expect, it, vi } from 'vitest'
import { getDb } from '../db/supabase.js'
import { avatarBucketReady } from './profile-avatars.js'

vi.mock('../db/supabase.js', () => ({ getDb: vi.fn() }))

function mockBucket(data: Record<string, unknown> | null, error: { message: string } | null = null) {
  vi.mocked(getDb).mockReturnValue({
    storage: {
      getBucket: async () => ({ data, error }),
    },
  } as unknown as ReturnType<typeof getDb>)
}

describe('avatar bucket readiness', () => {
  beforeEach(() => {
    mockBucket({
      public: false,
      file_size_limit: 400 * 1024,
      allowed_mime_types: ['image/png', 'image/jpeg', 'image/webp'],
    })
  })

  it('accepts a private bucket with restricted size and MIME types', async () => {
    await expect(avatarBucketReady()).resolves.toEqual({ ok: true })
  })

  it('rejects a public or unrestricted bucket', async () => {
    mockBucket({ public: true, file_size_limit: 400 * 1024, allowed_mime_types: ['image/png'] })
    await expect(avatarBucketReady()).resolves.toMatchObject({ ok: false })
    mockBucket({ public: false, file_size_limit: null, allowed_mime_types: ['image/png'] })
    await expect(avatarBucketReady()).resolves.toMatchObject({ ok: false })
    mockBucket({ public: false, file_size_limit: 400 * 1024, allowed_mime_types: [] })
    await expect(avatarBucketReady()).resolves.toMatchObject({ ok: false })
  })

  it('fails safely when Storage is missing', async () => {
    vi.mocked(getDb).mockReturnValue({ storage: {} } as unknown as ReturnType<typeof getDb>)
    await expect(avatarBucketReady()).resolves.toMatchObject({ ok: false })
  })
})
