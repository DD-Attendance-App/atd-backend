import type { SupabaseClient } from '@supabase/supabase-js'

export function slugifyCompany(name: string) {
  const s = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48)
  return s || `company-${Date.now()}`
}

export function friendlyWorkspaceError(message: string): string {
  const m = message.trim()
  if (/uq_warehouses_company_code|warehouses.*code|duplicate key.*code/i.test(m)) {
    return 'This site code is already in use within your company. Choose another code.'
  }
  if (/duplicate key|unique constraint|23505/i.test(m)) {
    return 'We could not create your workspace. Please try again.'
  }
  if (/violates|constraint|pkey/i.test(m) && m.length > 80) {
    return 'We could not create your workspace. Please try again.'
  }
  return m
}

type WarehouseRow = { id: string; code: string; name: string; address: string | null; is_active: boolean; company_id?: string | null }

export type WorkspaceCreateInput = {
  adminUserId: string
  companyName: string
  siteName: string
  code: string
}

export type WorkspaceCreateResult =
  | { ok: true; warehouse: WarehouseRow; company_id: string | null; reused: boolean }
  | { ok: false; status: number; error: string }

async function findWarehouseByCompanyCode(
  db: SupabaseClient,
  companyId: string,
  code: string,
): Promise<WarehouseRow | null> {
  const { data, error } = await db
    .from('warehouses')
    .select('id, code, name, address, is_active, company_id')
    .eq('company_id', companyId)
    .eq('code', code)
    .maybeSingle()
  if (error || !data) return null
  return data as WarehouseRow
}

export async function userMayAccessWarehouse(
  db: SupabaseClient,
  warehouseId: string,
  userId: string,
  companyId: string | null,
): Promise<boolean> {
  const { data: wm } = await db
    .from('warehouse_members')
    .select('user_id')
    .eq('warehouse_id', warehouseId)
    .eq('user_id', userId)
    .maybeSingle()
  if (wm?.user_id) return true
  if (!companyId) return false
  const { data: wh } = await db
    .from('warehouses')
    .select('company_id')
    .eq('id', warehouseId)
    .maybeSingle()
  if (!wh?.company_id || wh.company_id !== companyId) return false
  const { data: cm } = await db
    .from('company_members')
    .select('company_id')
    .eq('company_id', companyId)
    .eq('user_id', userId)
    .eq('is_active', true)
    .maybeSingle()
  return !!cm
}

async function ensureWarehouseMember(
  db: SupabaseClient,
  warehouseId: string,
  userId: string,
) {
  await db.from('warehouse_members').upsert({
    warehouse_id: warehouseId,
    user_id: userId,
    role: 'owner',
  }, { onConflict: 'warehouse_id,user_id' })
}

async function markOnboardingDone(db: SupabaseClient, companyId: string | null) {
  if (!companyId) return
  await db.from('companies').update({ onboarding_step: 'done' }).eq('id', companyId)
}

async function finishWorkspace(
  db: SupabaseClient,
  warehouse: WarehouseRow,
  userId: string,
  companyId: string | null,
  reused: boolean,
): Promise<WorkspaceCreateResult> {
  const allowed = await userMayAccessWarehouse(db, warehouse.id, userId, companyId)
  if (!allowed) {
    return { ok: false, status: 403, error: 'You do not have access to this workspace.' }
  }
  await ensureWarehouseMember(db, warehouse.id, userId)
  await markOnboardingDone(db, companyId)
  return { ok: true, warehouse, company_id: companyId, reused }
}

/**
 * Idempotent workspace bootstrap scoped to the authenticated user's company membership.
 * Never reuses a warehouse in another tenant.
 */
export async function createOrReuseWorkspace(
  db: SupabaseClient,
  input: WorkspaceCreateInput,
): Promise<WorkspaceCreateResult> {
  const cleanCode = input.code.toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 12) || 'HQ'
  const siteLabel = input.siteName.trim()
  const whName = `${input.companyName.trim()} — ${siteLabel}`
  const adminUserId = input.adminUserId

  let companyId: string | null = null

  const { data: existingMember } = await db
    .from('company_members')
    .select('company_id')
    .eq('user_id', adminUserId)
    .eq('is_active', true)
    .limit(1)
    .maybeSingle()

  if (existingMember?.company_id) {
    companyId = existingMember.company_id as string
    const owned = await findWarehouseByCompanyCode(db, companyId, cleanCode)
    if (owned) {
      return finishWorkspace(db, owned, adminUserId, companyId, true)
    }
  }

  if (!companyId) {
    const { data: company, error: cErr } = await db
      .from('companies')
      .insert({
        name: input.companyName.trim(),
        slug: `${slugifyCompany(input.companyName)}-${adminUserId.slice(0, 8)}`,
        owner_user_id: adminUserId,
        onboarding_step: 'warehouse',
        status: 'active',
      })
      .select('id')
      .single()

    if (cErr) {
      if (/relation .* does not exist|Could not find the table/i.test(cErr.message)) {
        companyId = null
      } else if (/duplicate key|unique constraint|23505/i.test(cErr.message)) {
        const { data: memberRetry } = await db
          .from('company_members')
          .select('company_id')
          .eq('user_id', adminUserId)
          .eq('is_active', true)
          .limit(1)
          .maybeSingle()
        companyId = (memberRetry?.company_id as string | null) ?? null
        if (!companyId) {
          return { ok: false, status: 500, error: friendlyWorkspaceError(cErr.message) }
        }
        const owned = await findWarehouseByCompanyCode(db, companyId, cleanCode)
        if (owned) {
          return finishWorkspace(db, owned, adminUserId, companyId, true)
        }
      } else {
        return { ok: false, status: 500, error: friendlyWorkspaceError(cErr.message) }
      }
    } else {
      companyId = company.id
      await db.from('company_members').upsert({
        company_id: companyId,
        user_id: adminUserId,
        role: 'owner',
        is_active: true,
      }, { onConflict: 'company_id,user_id' })
      await db.from('company_entitlements').upsert({
        company_id: companyId,
        plan_code: 'free',
        status: 'active',
        limits_enforced: false,
      }, { onConflict: 'company_id' })
    }
  }

  const insertRow: Record<string, unknown> = {
    code: cleanCode,
    name: whName,
    address: input.companyName.trim(),
    is_active: true,
  }
  if (companyId) insertRow.company_id = companyId

  const { data: warehouse, error: wErr } = await db
    .from('warehouses')
    .insert(insertRow)
    .select('id, code, name, address, is_active, company_id')
    .single()

  if (wErr) {
    if (/column .*company_id/i.test(wErr.message) && companyId) {
      const retry = await db.from('warehouses').insert({
        code: cleanCode,
        name: whName,
        address: input.companyName.trim(),
        is_active: true,
      }).select('id, code, name, address, is_active').single()
      if (retry.error) {
        if (companyId && /duplicate key|unique constraint|23505/i.test(retry.error.message)) {
          return { ok: false, status: 400, error: friendlyWorkspaceError(retry.error.message) }
        }
        const status = /duplicate key|unique constraint|23505/i.test(retry.error.message) ? 400 : 500
        return { ok: false, status, error: friendlyWorkspaceError(retry.error.message) }
      }
      return finishWorkspace(db, retry.data as WarehouseRow, adminUserId, companyId, false)
    }

    if (/duplicate key|unique constraint|23505|uq_warehouses/i.test(wErr.message) && companyId) {
      const reused = await findWarehouseByCompanyCode(db, companyId, cleanCode)
      if (reused) {
        return finishWorkspace(db, reused, adminUserId, companyId, true)
      }
      return { ok: false, status: 400, error: friendlyWorkspaceError(wErr.message) }
    }
    return { ok: false, status: 500, error: friendlyWorkspaceError(wErr.message) }
  }

  return finishWorkspace(db, warehouse as WarehouseRow, adminUserId, companyId, false)
}