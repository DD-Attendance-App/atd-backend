import type { SupabaseClient } from '@supabase/supabase-js'
import {
  isMissingWarehouseCompanyIdColumn,
  warehouseSelectColumns,
  warehousesTableHasCompanyId,
} from './warehouse-schema.js'
import { provisionCompanyAttendanceDefaults } from '../services/company-provisioning.js'

export function slugifyCompany(name: string) {
  const s = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48)
  return s || `company-${Date.now()}`
}

export function friendlyWorkspaceError(message: string): string {
  const m = message.trim()
  if (isMissingWarehouseCompanyIdColumn(m) || /column .* does not exist/i.test(m)) {
    return 'We could not create your workspace. Please try again or contact support.'
  }
  if (/uq_warehouses_company_code|warehouses.*code|duplicate key.*code/i.test(m)) {
    return 'This site code is already in use within your company. Choose another code.'
  }
  if (/duplicate key value violates unique constraint.*warehouses_code|warehouses_code_key/i.test(m)) {
    return 'This site code is already in use. Choose another code.'
  }
  if (/duplicate key|unique constraint|23505/i.test(m)) {
    return 'We could not create your workspace. Please try again.'
  }
  if (/violates|constraint|pkey|PostgREST|postgres/i.test(m) && m.length > 60) {
    return 'We could not create your workspace. Please try again.'
  }
  return m.length > 120 ? 'We could not create your workspace. Please try again.' : m
}

type WarehouseRow = { id: string; code: string; name: string; address: string | null; is_active: boolean; company_id?: string | null }

export type WorkspaceCreateInput = {
  adminUserId: string
  companyName: string
  siteName: string
  code: string
  weeklyOffWeekday?: number
  salaryWorkingDays?: number
  timezone?: string
  seedIndiaHolidays?: boolean
  selfAttendanceEnabled?: boolean
  checkInEnabled?: boolean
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
    .select(warehouseSelectColumns(true))
    .eq('company_id', companyId)
    .eq('code', code)
    .maybeSingle()
  if (error) {
    if (isMissingWarehouseCompanyIdColumn(error.message)) return null
    return null
  }
  if (!data) return null
  return data as unknown as WarehouseRow
}

/** Legacy DB: warehouse.code is globally unique; scope reuse to warehouses the user already belongs to. */
async function findWarehouseForUserByCode(
  db: SupabaseClient,
  userId: string,
  code: string,
): Promise<WarehouseRow | null> {
  const { data: memberships, error: memErr } = await db
    .from('warehouse_members')
    .select('warehouse_id')
    .eq('user_id', userId)
  if (memErr || !memberships?.length) return null

  const ids = memberships.map((m) => m.warehouse_id as string)
  const { data, error } = await db
    .from('warehouses')
    .select(warehouseSelectColumns(false))
    .eq('code', code)
    .in('id', ids)
    .maybeSingle()
  if (error || !data) return null
  return data as unknown as WarehouseRow
}

async function findOwnedWarehouse(
  db: SupabaseClient,
  userId: string,
  companyId: string | null,
  code: string,
  hasCompanyId: boolean,
): Promise<WarehouseRow | null> {
  if (hasCompanyId && companyId) {
    return findWarehouseByCompanyCode(db, companyId, code)
  }
  return findWarehouseForUserByCode(db, userId, code)
}

export async function userMayAccessWarehouse(
  db: SupabaseClient,
  warehouseId: string,
  userId: string,
  companyId: string | null,
  hasCompanyId?: boolean,
): Promise<boolean> {
  const columnPresent = hasCompanyId ?? await warehousesTableHasCompanyId(db)

  const { data: wm } = await db
    .from('warehouse_members')
    .select('user_id')
    .eq('warehouse_id', warehouseId)
    .eq('user_id', userId)
    .maybeSingle()
  if (wm?.user_id) return true

  if (!columnPresent) {
    return false
  }

  if (!companyId) return false
  const { data: wh, error: whErr } = await db
    .from('warehouses')
    .select('company_id')
    .eq('id', warehouseId)
    .maybeSingle()
  if (whErr || !wh?.company_id || wh.company_id !== companyId) return false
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
  const { error } = await db.from('companies').update({ onboarding_step: 'done' }).eq('id', companyId)
  if (error && /relation .* does not exist|Could not find the table/i.test(error.message)) return
}

async function finishWorkspace(
  db: SupabaseClient,
  warehouse: WarehouseRow,
  userId: string,
  companyId: string | null,
  reused: boolean,
  hasCompanyId: boolean,
  newlyCreated = false,
  provisionOpts?: {
    weeklyOffWeekday?: number
    salaryWorkingDays?: number
    timezone?: string
    seedIndiaHolidays?: boolean
    selfAttendanceEnabled?: boolean
    checkInEnabled?: boolean
  },
): Promise<WorkspaceCreateResult> {
  if (newlyCreated) {
    if (companyId) {
      const { data: cm } = await db
        .from('company_members')
        .select('user_id')
        .eq('company_id', companyId)
        .eq('user_id', userId)
        .eq('is_active', true)
        .maybeSingle()
      if (!cm?.user_id) {
        return { ok: false, status: 403, error: 'You do not have access to this workspace.' }
      }
    }
  } else {
    const allowed = await userMayAccessWarehouse(db, warehouse.id, userId, companyId, hasCompanyId)
    if (!allowed) {
      return { ok: false, status: 403, error: 'You do not have access to this workspace.' }
    }
  }
  await ensureWarehouseMember(db, warehouse.id, userId)

  if (companyId && (newlyCreated || !reused)) {
    const patch: Record<string, unknown> = { updated_at: new Date().toISOString() }
    if (provisionOpts?.timezone) patch.timezone = provisionOpts.timezone
    if (provisionOpts?.selfAttendanceEnabled != null) {
      patch.self_attendance_enabled = provisionOpts.selfAttendanceEnabled
    }
    if (provisionOpts?.checkInEnabled != null) {
      patch.check_in_enabled = provisionOpts.checkInEnabled
    }
    if (Object.keys(patch).length > 1) {
      await db.from('companies').update(patch).eq('id', companyId)
    }
    await provisionCompanyAttendanceDefaults(db, companyId, {
      weeklyOffWeekday: provisionOpts?.weeklyOffWeekday,
      salaryWorkingDays: provisionOpts?.salaryWorkingDays,
      seedIndiaHolidays: provisionOpts?.seedIndiaHolidays,
    })
  } else if (companyId && reused) {
    // Ensure types exist even for reused workspaces that never got seeded.
    await provisionCompanyAttendanceDefaults(db, companyId, {
      weeklyOffWeekday: provisionOpts?.weeklyOffWeekday,
      salaryWorkingDays: provisionOpts?.salaryWorkingDays,
      seedIndiaHolidays: false,
    })
  }

  await markOnboardingDone(db, companyId)
  return { ok: true, warehouse, company_id: companyId, reused }
}

/**
 * Idempotent workspace bootstrap scoped to the authenticated user's company membership.
 * Supports v7 (warehouses.company_id) and legacy warehouses (member-scoped, global code uniqueness).
 */
export async function createOrReuseWorkspace(
  db: SupabaseClient,
  input: WorkspaceCreateInput,
): Promise<WorkspaceCreateResult> {
  let hasCompanyId: boolean
  try {
    hasCompanyId = await warehousesTableHasCompanyId(db)
  } catch {
    return { ok: false, status: 503, error: 'Workspace setup is temporarily unavailable. Please try again.' }
  }
  const cleanCode = input.code.toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 12) || 'HQ'
  const siteLabel = input.siteName.trim()
  const whName = `${input.companyName.trim()} — ${siteLabel}`
  const adminUserId = input.adminUserId
  const provisionOpts = {
    weeklyOffWeekday: input.weeklyOffWeekday,
    salaryWorkingDays: input.salaryWorkingDays,
    timezone: input.timezone,
    seedIndiaHolidays: input.seedIndiaHolidays,
    selfAttendanceEnabled: input.selfAttendanceEnabled,
    checkInEnabled: input.checkInEnabled,
  }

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
    const owned = await findOwnedWarehouse(db, adminUserId, companyId, cleanCode, hasCompanyId)
    if (owned) {
      return finishWorkspace(db, owned, adminUserId, companyId, true, hasCompanyId, false, provisionOpts)
    }
  }

  if (!companyId) {
    const companyInsert: Record<string, unknown> = {
      name: input.companyName.trim(),
      slug: `${slugifyCompany(input.companyName)}-${adminUserId.slice(0, 8)}`,
      owner_user_id: adminUserId,
      onboarding_step: 'warehouse',
      status: 'active',
    }
    if (input.timezone) companyInsert.timezone = input.timezone
    if (input.selfAttendanceEnabled != null) companyInsert.self_attendance_enabled = input.selfAttendanceEnabled
    if (input.checkInEnabled != null) companyInsert.check_in_enabled = input.checkInEnabled

    const { data: company, error: cErr } = await db
      .from('companies')
      .insert(companyInsert)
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
        const owned = await findOwnedWarehouse(db, adminUserId, companyId, cleanCode, hasCompanyId)
        if (owned) {
          return finishWorkspace(db, owned, adminUserId, companyId, true, hasCompanyId, false, provisionOpts)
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
  if (hasCompanyId && companyId) insertRow.company_id = companyId

  const { data: warehouse, error: wErr } = await db
    .from('warehouses')
    .insert(insertRow)
    .select(warehouseSelectColumns(hasCompanyId))
    .single()

  if (wErr) {
    if (/duplicate key|unique constraint|23505|uq_warehouses/i.test(wErr.message)) {
      const reused = await findOwnedWarehouse(db, adminUserId, companyId, cleanCode, hasCompanyId)
      if (reused) {
        return finishWorkspace(db, reused, adminUserId, companyId, true, hasCompanyId, false, provisionOpts)
      }
      return { ok: false, status: 400, error: friendlyWorkspaceError(wErr.message) }
    }
    return { ok: false, status: 500, error: friendlyWorkspaceError(wErr.message) }
  }

  return finishWorkspace(
    db, warehouse as unknown as WarehouseRow, adminUserId, companyId, false, hasCompanyId, true, provisionOpts,
  )
}