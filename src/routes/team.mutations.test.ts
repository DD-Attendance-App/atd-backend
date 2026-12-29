import Fastify from 'fastify'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { getDb } from '../db/supabase.js'
import { teamRoutes } from './team.js'

vi.mock('../db/supabase.js', () => ({ getDb: vi.fn() }))
vi.mock('../config.js', () => ({ env: { TENANT_MODE: true } }))

const userId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const company = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const warehouse = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const profileWrites: Array<Record<string, unknown>> = []
const membershipWrites: Array<Record<string, unknown>> = []

function mockDb(opts: { suspended?: boolean } = {}) {
  vi.mocked(getDb).mockReturnValue({
    from(table: string) {
      const filters: Record<string, unknown> = {}
      const chain: Record<string, unknown> = {
        select: () => chain,
        eq: (col: string, value: unknown) => {
          filters[col] = value
          return chain
        },
        in: () => chain,
        then: (resolve: (value: unknown) => unknown) => Promise.resolve({
          data: table === 'warehouse_members' ? [{ warehouse_id: warehouse }] : [],
          error: null,
        }).then(resolve),
        maybeSingle: async () => {
          if (table === 'user_profiles') return { data: { id: userId, role: 'manager', is_super_admin: false }, error: null }
          if (table === 'company_members') {
            return {
              data: {
                user_id: userId,
                company_id: company,
                role: 'manager',
                is_active: opts.suspended ? false : true,
              },
              error: null,
            }
          }
          if (table === 'warehouses') return { data: { id: warehouse, company_id: company }, error: null }
          return { data: null, error: null }
        },
        update: (patch: Record<string, unknown>) => {
          if (table === 'user_profiles') profileWrites.push(patch)
          if (table === 'company_members') membershipWrites.push(patch)
          const next = { eq: () => next, then: (resolve: (v: unknown) => unknown) => Promise.resolve({ error: null }).then(resolve) }
          return next
        },
        insert: async (row: Record<string, unknown>) => {
          membershipWrites.push(row)
          return { error: null }
        },
        upsert: async (row: Record<string, unknown>) => {
          membershipWrites.push(row)
          return { error: null }
        },
      }
      return chain
    },
  } as unknown as ReturnType<typeof getDb>)
}

const app = Fastify()
app.decorate('authenticateAdmin', async (req) => {
  req.admin = {
    id: 'admin', role: 'admin', company_id: company, company_role: 'admin',
    warehouse_ids: [warehouse], is_super_admin: false, permissions: ['users:manage'],
    company_ids: [company],
  }
})
app.decorate('requirePermission', () => async () => {})
await app.register(teamRoutes)
afterAll(() => app.close())

describe('team mutation security', () => {
  beforeEach(() => {
    profileWrites.length = 0
    membershipWrites.length = 0
    mockDb()
  })

  it('PUT updates company membership without writing the global profile role', async () => {
    const res = await app.inject({
      method: 'PUT', url: '/api/admin/team', payload: { user_id: userId, role: 'viewer' },
    })
    expect(res.statusCode).toBe(200)
    expect(profileWrites).toEqual([])
    expect(membershipWrites.some(row => row.role === 'viewer')).toBe(true)
  })

  it('does not reactivate a suspended member during warehouse assignment', async () => {
    mockDb({ suspended: true })
    const res = await app.inject({
      method: 'POST', url: '/api/admin/team',
      payload: { user_id: userId, warehouse_id: warehouse, role: 'manager' },
    })
    expect(res.statusCode).toBe(409)
    expect(membershipWrites).toEqual([])
  })
})
