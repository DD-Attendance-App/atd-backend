import Fastify from 'fastify'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { getDb } from '../db/supabase.js'
import { teamRoutes } from './team.js'

vi.mock('../db/supabase.js', () => ({ getDb: vi.fn() }))
vi.mock('../config.js', () => ({ env: { TENANT_MODE: true } }))

const deleted: { table: string; filter: Record<string, unknown> }[] = []
const userId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const company = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'

function mockDb(targetWarehouses = ['wh-1', 'wh-2']) {
  vi.mocked(getDb).mockReturnValue({
    auth: { admin: { deleteUser: vi.fn() } },
    from(table: string) {
      const chain: Record<string, unknown> = {}
      const filters: Record<string, unknown> = {}
      chain.eq = (col: string, value: unknown) => {
        filters[col] = value
        return chain
      }
      chain.in = (col: string, ids: string[]) => {
        if (table !== 'warehouse_members' || col !== 'warehouse_id' || filters.user_id !== userId) {
          throw new Error('Unexpected membership query')
        }
        const shared = targetWarehouses.filter(id => ids.includes(id))
        return { data: shared.map(warehouse_id => ({ warehouse_id })), error: null }
      }
      chain.maybeSingle = async () => {
        if (table === 'user_profiles') {
          return { data: { id: userId, role: 'manager', is_super_admin: false }, error: null }
        }
        return { data: null, error: null }
      }
      chain.delete = () => ({
        eq: (col: string, val: unknown) => ({
          eq: (c2: string, v2: unknown) => {
            deleted.push({ table, filter: { [col]: val, [c2]: v2 } })
            return { error: null }
          },
          in: (c2: string, vals: unknown[]) => {
            deleted.push({ table, filter: { [col]: val, [c2]: vals } })
            return { error: null }
          },
        }),
      })
      if (table === 'warehouses') {
        chain.eq = (col: string, value: string) => ({
          data: col === 'company_id' && value === company ? [{ id: 'wh-1' }] : [],
          error: null,
        })
      }
      chain.select = (cols: string, opts?: { count?: string; head?: boolean }) => {
        if (opts?.head) {
          return {
            eq: () => ({ error: null, count: 1 }),
          }
        }
        return chain
      }
      return chain
    },
  } as unknown as ReturnType<typeof getDb>)
}

const app = Fastify()
app.decorate('authenticateAdmin', async (req) => {
  req.admin = {
    id: 'admin', role: 'admin', company_id: company, warehouse_ids: ['wh-1'],
    is_super_admin: false, permissions: ['users:manage'], company_ids: [company],
  }
})
app.decorate('requirePermission', () => async () => {})
app.register(teamRoutes)
afterAll(() => app.close())

describe('DELETE /api/admin/team/users/:id', () => {
  beforeEach(() => {
    deleted.length = 0
    mockDb()
  })

  it('denies removal when the target only belongs to an unshared warehouse', async () => {
    mockDb(['wh-2'])
    const res = await app.inject({ method: 'DELETE', url: `/api/admin/team/users/${userId}` })
    expect(res.statusCode).toBe(403)
    expect(deleted).toEqual([])
    expect(getDb().auth.admin.deleteUser).not.toHaveBeenCalled()
  })

  it('removes company membership without global auth delete', async () => {
    const res = await app.inject({ method: 'DELETE', url: `/api/admin/team/users/${userId}` })
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.scope).toBe('company')
    expect(body.removed_from_company_id).toBe(company)
    expect(body.memberships_remaining).toBe(1)
    expect(deleted).toEqual([
      { table: 'warehouse_members', filter: { user_id: userId, warehouse_id: ['wh-1'] } },
      { table: 'company_members', filter: { user_id: userId, company_id: company } },
    ])
    expect(body.auth_preserved).toBe(true)
    expect(getDb().auth.admin.deleteUser).not.toHaveBeenCalled()
    expect(deleted.some(d => d.table === 'company_members')).toBe(true)
    expect(deleted.some(d => d.table === 'user_profiles')).toBe(false)
  })
})