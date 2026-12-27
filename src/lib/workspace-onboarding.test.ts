import { describe, expect, it, vi, beforeEach } from 'vitest'
import {
  createOrReuseWorkspace,
  friendlyWorkspaceError,
  userMayAccessWarehouse,
} from './workspace-onboarding.js'
import { resetWarehouseSchemaCacheForTests } from './warehouse-schema.js'

describe('friendlyWorkspaceError', () => {
  it('humanizes warehouse code conflicts', () => {
    expect(friendlyWorkspaceError('duplicate key uq_warehouses_company_code')).toMatch(/site code/)
  })

  it('never exposes missing company_id column errors', () => {
    const out = friendlyWorkspaceError('column warehouses.company_id does not exist')
    expect(out).not.toContain('company_id')
    expect(out).toMatch(/workspace/i)
  })

  it('humanizes global warehouse code unique violations', () => {
    expect(friendlyWorkspaceError('duplicate key value violates unique constraint "warehouses_code_key"')).toMatch(
      /site code/i,
    )
  })
})

/** Production hybrid: companies + warehouse_members exist; warehouses.company_id missing */
function createLegacyHybridDb(state: {
  warehouses: Array<{ id: string; code: string; name: string; address: string | null; is_active: boolean }>
  companies: Array<{ id: string; name: string; slug: string; owner_user_id: string }>
  company_members: Array<{ company_id: string; user_id: string; role: string; is_active: boolean }>
  warehouse_members: Array<{ warehouse_id: string; user_id: string; role: string }>
}) {
  const missingCompanyId = 'column warehouses.company_id does not exist'

  const chain = (table: string) => {
    const filters: Record<string, unknown> = {}
    let op: 'select' | 'insert' | 'upsert' | 'update' = 'select'
    let insertPayload: Record<string, unknown> | null = null
    let upsertPayload: Record<string, unknown> | null = null

    const api = {
      then(onFulfilled: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) {
        return Promise.resolve(resolveMany()).then(onFulfilled, onRejected)
      },
      select(cols: string) {
        if (table === 'warehouses' && /company_id/.test(cols)) {
          return {
            limit: () => Promise.resolve({ error: { message: missingCompanyId } }),
            eq: () => api,
            maybeSingle: () => Promise.resolve({ error: { message: missingCompanyId } }),
            single: () => Promise.resolve({ error: { message: missingCompanyId } }),
            in: () => api,
          }
        }
        return api
      },
      eq(col: string, val: unknown) {
        filters[col] = val
        return api
      },
      in(col: string, vals: unknown[]) {
        filters[`${col}__in`] = vals
        return api
      },
      limit() {
        return api
      },
      insert(row: Record<string, unknown>) {
        op = 'insert'
        insertPayload = row
        return api
      },
      upsert(row: Record<string, unknown>, _opts?: unknown) {
        op = 'upsert'
        upsertPayload = row
        if (table === 'warehouse_members') {
          const wh = row.warehouse_id as string
          const uid = row.user_id as string
          if (!state.warehouse_members.some((m) => m.warehouse_id === wh && m.user_id === uid)) {
            state.warehouse_members.push({
              warehouse_id: wh,
              user_id: uid,
              role: String(row.role ?? 'owner'),
            })
          }
        }
        if (table === 'company_members') {
          const cid = row.company_id as string
          const uid = row.user_id as string
          if (!state.company_members.some((m) => m.company_id === cid && m.user_id === uid)) {
            state.company_members.push({
              company_id: cid,
              user_id: uid,
              role: String(row.role ?? 'owner'),
              is_active: row.is_active !== false,
            })
          }
        }
        return Promise.resolve({ data: row, error: null })
      },
      update() {
        op = 'update'
        return api
      },
      maybeSingle: () => resolveOne(),
      single: () => resolveOne(),
    }

    function resolveMany() {
      const rows = (state as Record<string, unknown[]>)[table] ?? []
      const hit = rows.filter((r) => matchFilters(r))
      return { data: hit, error: null }
    }

    function matchFilters(r: unknown) {
      for (const [k, v] of Object.entries(filters)) {
        if (k.endsWith('__in')) {
          const col = k.replace('__in', '')
          if (!((v as unknown[]).includes((r as Record<string, unknown>)[col]))) return false
        } else if ((r as Record<string, unknown>)[k] !== v) {
          return false
        }
      }
      return true
    }

    function resolveOne() {
      if (table === 'warehouses' && op === 'insert' && insertPayload) {
        if (state.warehouses.some((w) => w.code === insertPayload!.code)) {
          return Promise.resolve({
            error: { message: 'duplicate key value violates unique constraint "warehouses_code_key"' },
          })
        }
        const row = {
          id: `wh-${state.warehouses.length + 1}`,
          code: String(insertPayload.code),
          name: String(insertPayload.name),
          address: (insertPayload.address as string | null) ?? null,
          is_active: true,
        }
        state.warehouses.push(row)
        return Promise.resolve({ data: row, error: null })
      }

      if (table === 'companies' && op === 'insert') {
        const id = `co-${state.companies.length + 1}`
        const row = { id, ...(insertPayload as object) } as { id: string; name: string; slug: string; owner_user_id: string }
        state.companies.push(row)
        return Promise.resolve({ data: { id }, error: null })
      }

      const hit = ((state as Record<string, unknown[]>)[table] ?? []).filter((r) => matchFilters(r))
      return Promise.resolve({ data: hit[0] ?? null, error: null })
    }

    return api
  }

  return {
    from: chain,
    rpc: () => Promise.resolve({
      data: { inserted_types: 0, inserted_weekly_offs: 0, inserted_holidays: 0 },
      error: null,
    }),
  }
}

describe('createOrReuseWorkspace legacy schema', () => {
  beforeEach(() => resetWarehouseSchemaCacheForTests())

  it('creates warehouse without querying warehouses.company_id', async () => {
    const state = {
      warehouses: [] as Array<{ id: string; code: string; name: string; address: string | null; is_active: boolean }>,
      companies: [] as Array<{ id: string; name: string; slug: string; owner_user_id: string }>,
      company_members: [] as Array<{ company_id: string; user_id: string; role: string; is_active: boolean }>,
      warehouse_members: [] as Array<{ warehouse_id: string; user_id: string; role: string }>,
    }
    const db = createLegacyHybridDb(state)
    const result = await createOrReuseWorkspace(db as never, {
      adminUserId: 'user-1',
      companyName: 'Acme',
      siteName: 'HQ',
      code: 'HQ',
    })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.warehouse.code).toBe('HQ')
      expect(state.warehouse_members.some((m) => m.user_id === 'user-1')).toBe(true)
    }
    expect(state.warehouses).toHaveLength(1)
    expect('company_id' in (state.warehouses[0] as object)).toBe(false)
  })

  it('reuses warehouse on retry for same user and code', async () => {
    const state = {
      warehouses: [{ id: 'wh-1', code: 'HQ', name: 'Acme — HQ', address: 'Acme', is_active: true }],
      companies: [{ id: 'co-1', name: 'Acme', slug: 'acme-user-1', owner_user_id: 'user-1' }],
      company_members: [{ company_id: 'co-1', user_id: 'user-1', role: 'owner', is_active: true }],
      warehouse_members: [{ warehouse_id: 'wh-1', user_id: 'user-1', role: 'owner' }],
    }
    const db = createLegacyHybridDb(state)
    const result = await createOrReuseWorkspace(db as never, {
      adminUserId: 'user-1',
      companyName: 'Acme',
      siteName: 'HQ',
      code: 'HQ',
    })
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.reused).toBe(true)
    expect(state.warehouses).toHaveLength(1)
  })
})

describe('userMayAccessWarehouse', () => {
  beforeEach(() => resetWarehouseSchemaCacheForTests())

  it('allows member without company_id column', async () => {
    const db = {
      from(table: string) {
        if (table === 'warehouse_members') {
          return {
            select: () => ({
              eq: () => ({
                eq: () => ({
                  maybeSingle: () => Promise.resolve({ data: { user_id: 'u1' } }),
                }),
              }),
            }),
          }
        }
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: () => Promise.resolve({ error: { message: 'column warehouses.company_id does not exist' } }),
            }),
          }),
        }
      },
    }
    await expect(userMayAccessWarehouse(db as never, 'wh-1', 'u1', 'co-1', false)).resolves.toBe(true)
  })
})