import type { SupabaseClient } from '@supabase/supabase-js'

let warehousesCompanyIdCached: boolean | null = null

/** Probe PostgREST for warehouses.company_id (v7). Cached for process lifetime. */
export async function warehousesTableHasCompanyId(db: SupabaseClient): Promise<boolean> {
  if (warehousesCompanyIdCached !== null) return warehousesCompanyIdCached
  const { error } = await db.from('warehouses').select('company_id').limit(1)
  if (!error) {
    warehousesCompanyIdCached = true
    return true
  }
  if (isMissingWarehouseCompanyIdColumn(error.message)) {
    warehousesCompanyIdCached = false
    return false
  }
  throw new Error(`Warehouse schema probe failed: ${error.message}`)
}

export function resetWarehouseSchemaCacheForTests(): void {
  warehousesCompanyIdCached = null
}

export function isMissingWarehouseCompanyIdColumn(message: string): boolean {
  return /column ['"]?warehouses\.company_id|column .*\.company_id does not exist|column .*company_id.* does not exist/i.test(
    message,
  )
}

export function warehouseSelectColumns(hasCompanyId: boolean): string {
  return hasCompanyId
    ? 'id, code, name, address, is_active, company_id'
    : 'id, code, name, address, is_active'
}