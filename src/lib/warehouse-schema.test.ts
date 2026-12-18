import { describe, expect, it, beforeEach } from 'vitest'
import {
  isMissingWarehouseCompanyIdColumn,
  resetWarehouseSchemaCacheForTests,
  warehousesTableHasCompanyId,
} from './warehouse-schema.js'

function mockDb(errors: Record<string, string | null>) {
  return {
    from(table: string) {
      return {
        select() {
          return {
            limit() {
              const msg = errors[table] ?? null
              return Promise.resolve(msg ? { error: { message: msg } } : { error: null })
            },
          }
        },
      }
    },
  }
}

describe('warehouse-schema', () => {
  beforeEach(() => resetWarehouseSchemaCacheForTests())

  it('detects missing warehouses.company_id', () => {
    expect(isMissingWarehouseCompanyIdColumn('column warehouses.company_id does not exist')).toBe(true)
  })

  it('caches schema probe', async () => {
    const db = mockDb({ warehouses: 'column warehouses.company_id does not exist' })
    await expect(warehousesTableHasCompanyId(db as never)).resolves.toBe(false)
    await expect(warehousesTableHasCompanyId(db as never)).resolves.toBe(false)
  })

  it('returns true when column exists', async () => {
    const db = mockDb({ warehouses: null })
    await expect(warehousesTableHasCompanyId(db as never)).resolves.toBe(true)
  })

  it('throws on unexpected probe errors (no legacy fallback)', async () => {
    const db = mockDb({ warehouses: 'connection failure' })
    await expect(warehousesTableHasCompanyId(db as never)).rejects.toThrow(/probe failed/)
  })
})