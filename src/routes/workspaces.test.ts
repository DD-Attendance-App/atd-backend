import Fastify from 'fastify'
import { describe, expect, it, vi } from 'vitest'
import { getDb } from '../db/supabase.js'
import { workspaceRoutes } from './workspaces.js'

vi.mock('../db/supabase.js', () => ({ getDb: vi.fn() }))

const app = Fastify()
app.decorate('authenticateAdmin', async (req: { admin?: unknown }) => {
  req.admin = {
    id: 'u1',
    company_ids: ['c1', 'c2'],
    company_id: 'c1',
    company_role: 'admin',
  }
})
app.register(workspaceRoutes)

describe('GET /api/admin/workspaces', () => {
  it('returns scoped workspace list', async () => {
    vi.mocked(getDb).mockReturnValue({
      from: (table: string) => ({
        select: () => ({
          in: async () => (table === 'companies'
            ? { data: [{ id: 'c1', name: 'Alpha', status: 'active' }, { id: 'c2', name: 'Beta', status: 'active' }], error: null }
            : { data: [], error: null }),
          eq: () => ({
            eq: async () => ({
              data: [
                { company_id: 'c1', role: 'admin', is_active: true },
                { company_id: 'c2', role: 'viewer', is_active: true },
              ],
              error: null,
            }),
          }),
        }),
      }),
    } as unknown as ReturnType<typeof getDb>)

    const res = await app.inject('/api/admin/workspaces')
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.workspaces).toHaveLength(2)
    expect(body.active_company_id).toBe('c1')
  })
})