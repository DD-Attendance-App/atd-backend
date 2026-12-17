import { describe, expect, it, vi } from 'vitest'
import { ensureAdminUserProfile } from './bootstrap-profile.js'

function mockDb(state: {
  profiles: Map<string, Record<string, unknown>>
}) {
  return {
    from(table: string) {
      if (table !== 'user_profiles') throw new Error('unexpected table')
      const api = {
        select: () => api,
        eq: (_col: string, id: string) => ({
          maybeSingle: async () => ({
            data: state.profiles.get(id) ?? null,
            error: null,
          }),
        }),
        upsert: async (row: Record<string, unknown>, opts?: { ignoreDuplicates?: boolean }) => {
          const id = String(row.id)
          if (opts?.ignoreDuplicates && state.profiles.has(id)) {
            return { error: null }
          }
          if (state.profiles.has(id)) {
            return { error: { message: 'duplicate key value violates unique constraint "user_profiles_pkey"' } }
          }
          state.profiles.set(id, row)
          return { error: null }
        },
      }
      return api
    },
  } as never
}

describe('ensureAdminUserProfile', () => {
  it('returns existing profile without insert', async () => {
    const profiles = new Map([['u1', { id: 'u1', role: 'admin' }]])
    const db = mockDb({ profiles })
    const res = await ensureAdminUserProfile(db, {
      userId: 'u1',
      email: 'a@b.com',
      displayName: 'A',
      phone: null,
    })
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.created).toBe(false)
      expect(res.profileId).toBe('u1')
    }
    expect(profiles.size).toBe(1)
  })

  it('creates profile when missing', async () => {
    const profiles = new Map<string, Record<string, unknown>>()
    const db = mockDb({ profiles })
    const res = await ensureAdminUserProfile(db, {
      userId: 'u2',
      email: 'x@y.com',
      displayName: 'X',
      phone: null,
    })
    expect(res).toEqual({ ok: true, created: true, profileId: 'u2' })
  })

  it('concurrent ignoreDuplicates still verifies profile row', async () => {
    const profiles = new Map<string, Record<string, unknown>>()
    const db = mockDb({ profiles })
    const input = { userId: 'u3', email: 'c@d.com', displayName: 'C', phone: null }
    const [a, b] = await Promise.all([
      ensureAdminUserProfile(db, input),
      ensureAdminUserProfile(db, input),
    ])
    expect(a.ok && b.ok).toBe(true)
    expect(profiles.has('u3')).toBe(true)
  })
})