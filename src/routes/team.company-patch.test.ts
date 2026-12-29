import Fastify from 'fastify'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { getDb } from '../db/supabase.js'
import { teamRoutes } from './team.js'

vi.mock('../db/supabase.js', () => ({ getDb: vi.fn() }))
vi.mock('../config.js', () => ({ env: { TENANT_MODE: true } }))

const userId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const company = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const otherCompany = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const updates: Array<{ table: string; patch: Record<string, unknown> }> = []
const passwordUpdates: string[] = []

function mockDb(opts: { member?: boolean; otherCompany?: boolean } = {}) {
  const member = opts.member !== false
  vi.mocked(getDb).mockReturnValue({
    auth: { admin: { updateUserById: vi.fn(async (id: string) => { passwordUpdates.push(id); return { error: null } }) } },
    from(table: string) {
      const filters: Record<string, unknown> = {}
      const result = () => {
        if (table === 'company_members' && filters.user_id === userId && !filters.company_id) {
          return {
            data: [
              { company_id: company, is_active: true },
              ...(opts.otherCompany ? [{ company_id: otherCompany, is_active: true }] : []),
            ],
            error: null,
          }
        }
        if (table === 'warehouse_members') return { data: [{ warehouse_id: 'wh-1' }], error: null }
        return { data: null, error: null }
      }
      const chain: Record<string, unknown> = {
        select: () => chain,
        eq: (col: string, value: unknown) => {
          filters[col] = value
          return chain
        },
        in: () => chain,
        maybeSingle: async () => {
          if (table === 'user_profiles') {
            return { data: { id: userId, role: 'manager', is_super_admin: false }, error: null }
          }
          if (table === 'company_members' && filters.company_id === company) {
            return {
              data: member ? { user_id: userId, company_id: company, role: 'manager', is_active: true } : null,
              error: null,
            }
          }
          return { data: null, error: null }
        },
        update: (patch: Record<string, unknown>) => {
          updates.push({ table, patch })
          const chainUpdate = {
            eq: () => chainUpdate,
            then: (resolve: (value: unknown) => unknown) => Promise.resolve({ error: null }).then(resolve),
          }
          return chainUpdate
        },
        upsert: async () => ({ error: null }),
        then: (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
          Promise.resolve(result()).then(resolve, reject),
      }
      return chain
    },
  } as unknown as ReturnType<typeof getDb>)
}

const app = Fastify()
app.decorate('authenticateAdmin', async (req) => {
  req.admin = {
    id: 'admin', role: 'admin', company_id: company, company_role: 'admin',
    warehouse_ids: ['wh-1'], is_super_admin: false, permissions: ['users:manage'],
    company_ids: [company],
  }
})
app.decorate('requirePermission', () => async () => {})
app.register(teamRoutes)
afterAll(() => app.close())

describe('PATCH /api/admin/team/users/:id', () => {
  beforeEach(() => {
    updates.length = 0
    passwordUpdates.length = 0
    mockDb()
  })

  it('rejects updates when the target is not a member of the active company', async () => {
    mockDb({ member: false })
    const res = await app.inject({
      method: 'PATCH', url: `/api/admin/team/users/${userId}`, payload: { is_active: false },
    })
    expect(res.statusCode).toBe(403)
    expect(updates).toEqual([])
  })

  it('deactivates company membership without writing global user_profiles.is_active', async () => {
    const res = await app.inject({
      method: 'PATCH', url: `/api/admin/team/users/${userId}`, payload: { is_active: false },
    })
    expect(res.statusCode).toBe(200)
    expect(res.json().scope).toBe('company')
    expect(updates).toEqual([{ table: 'company_members', patch: { is_active: false } }])
  })

  it('blocks password reset when the account belongs to another company', async () => {
    mockDb({ otherCompany: true })
    const res = await app.inject({
      method: 'PATCH', url: `/api/admin/team/users/${userId}`, payload: { password: 'secret1' },
    })
    expect(res.statusCode).toBe(403)
    expect(passwordUpdates).toEqual([])
  })

  it('rejects a mixed password and invalid role before any write', async () => {
    const res = await app.inject({
      method: 'PATCH',
      url: `/api/admin/team/users/${userId}`,
      payload: { password: 'secret1', role: 'super_admin' },
    })
    expect(res.statusCode).toBe(400)
    expect(passwordUpdates).toEqual([])
    expect(updates).toEqual([])
  })
})
