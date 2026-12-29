import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

function read(rel: string) {
  return readFileSync(join(root, rel), 'utf8')
}

/**
 * Contract tests: ensure P0 security fixes remain in source (deployable patch surface).
 * These catch regressions where enums or asserts are accidentally removed.
 */
describe('P0 security source contracts', () => {
  it('team routes reject super_admin in company role enums', () => {
    const src = read('routes/team.ts')
    expect(src).toMatch(/COMPANY_ROLES|z\.enum\(\[?'admin'/)
    expect(src).toContain("error: 'Cannot modify a platform administrator'")
    expect(src).toContain('Platform administrators cannot be deleted from company team APIs')
    expect(src).toContain('assertWarehouseAccess')
    // Must not allow z.enum including super_admin for company PATCH/PUT
    expect(src).not.toMatch(/z\.enum\(\[[^\]]*super_admin[^\]]*\]\).*(?:password|user_id)/s)
  })

  it('warehouse PATCH asserts access before update', () => {
    const src = read('routes/warehouses.ts')
    const patchIdx = src.indexOf("app.patch('/api/admin/warehouses/:id'")
    expect(patchIdx).toBeGreaterThan(-1)
    const slice = src.slice(patchIdx, patchIdx + 600)
    expect(slice).toContain('assertWarehouseAccess')
  })

  it('bootstrap-profile fail-closed when BLOCK_SELF_SERVE_BOOTSTRAP and never sets is_super_admin true', () => {
    const src = read('routes/auth.ts')
    expect(src).toContain('BLOCK_SELF_SERVE_BOOTSTRAP')
    expect(src).toContain('PUBLIC_REGISTRATION_DISABLED')
    const bootstrapSrc = read('lib/bootstrap-profile.ts')
    expect(bootstrapSrc).toMatch(/is_super_admin:\s*false/)
    expect(bootstrapSrc).not.toMatch(/is_super_admin:\s*true/)
  })

  it('config defaults keep registration and tenant mode off for safe P0 deploy', () => {
    const src = read('config.ts')
    expect(src).toMatch(/PUBLIC_REGISTRATION:[\s\S]*?\.default\('false'\)/)
    expect(src).toMatch(/TENANT_MODE:[\s\S]*?\.default\('false'\)/)
  })

  it('company-scope fails closed under TENANT_MODE (no unrestricted fallback)', () => {
    const src = read('lib/company-scope.ts')
    expect(src).toContain('TENANT_UNAVAILABLE')
    expect(src).toContain('interpretCompanyTableError')
    expect(src).not.toMatch(/return \{\s*ok:\s*true,\s*companyId:\s*null[\s\S]*unrestricted/i)
    // Missing table + TENANT_MODE → 503, not empty/global access
    expect(src).toMatch(/TENANT_MODE[\s\S]*?503/)
  })

  it('team listing prefers company membership over warehouse share', () => {
    const src = read('routes/team.ts')
    expect(src).toContain('userIdsSharingCompanies')
    expect(src).toContain('useCompany')
  })

  it('team user create establishes company_members before warehouse_members (P1-C07)', () => {
    const src = read('routes/team.ts')
    expect(src).toContain('ensureActiveCompanyMembership')
    const createIdx = src.indexOf("app.post('/api/admin/team/users'")
    expect(createIdx).toBeGreaterThan(-1)
    const createSlice = src.slice(createIdx, createIdx + 4500)
    const companyBefore = createSlice.indexOf('ensureActiveCompanyMembership')
    const whAfter = createSlice.indexOf("from('warehouse_members').upsert")
    expect(companyBefore).toBeGreaterThan(-1)
    expect(whAfter).toBeGreaterThan(companyBefore)
    expect(createSlice).toContain('cleanupCreatedUser')
  })

  it('team PATCH is company-scoped and does not globally deactivate multi-company users', () => {
    const src = read('routes/team.ts')
    const patchIdx = src.indexOf("app.patch('/api/admin/team/users/:id'")
    expect(patchIdx).toBeGreaterThan(-1)
    const slice = src.slice(patchIdx, patchIdx + 7000)
    expect(slice).toContain('Select a company first. Team updates are company-scoped.')
    expect(slice).toContain('User is not a member of this company')
    expect(slice).toContain("from('company_members')")
    expect(slice).toContain('Password reset is not available here')
    expect(slice).not.toMatch(/patch\.is_active\s*=\s*body\.is_active/)
  })
})
