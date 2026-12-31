import { describe, it, expect, vi, beforeEach } from 'vitest'
import { buildApp } from '../app.js'

vi.mock('../lib/readiness.js', () => ({
  collectReadiness: vi.fn(),
}))

import { collectReadiness } from '../lib/readiness.js'

describe('GET /health/ready', () => {
  beforeEach(() => {
    vi.mocked(collectReadiness).mockReset()
  })

  it('returns 503 when not ready', async () => {
    vi.mocked(collectReadiness).mockResolvedValue({
      ok: false,
      revision: 'sha1',
      revision_ok: false,
      db: { ok: false, reason: 'database_timeout' },
      schema: { ok: false, reason: 'skipped_db_unreachable' },
    })
    const app = await buildApp()
    const res = await app.inject({ method: 'GET', url: '/health/ready?revision=sha2' })
    expect(res.statusCode).toBe(503)
    await app.close()
  })

  it('returns 200 when ready', async () => {
    vi.mocked(collectReadiness).mockResolvedValue({
      ok: true,
      revision: 'sha2',
      revision_ok: true,
      db: { ok: true },
      schema: { ok: true, versions: ['v7'] },
    })
    const app = await buildApp()
    const res = await app.inject({ method: 'GET', url: '/health/ready?revision=sha2' })
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.ok).toBe(true)
    await app.close()
  })
})