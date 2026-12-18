import { describe, expect, it } from 'vitest'
import { friendlyWorkspaceError } from './workspace-onboarding.js'

describe('friendlyWorkspaceError', () => {
  it('humanizes warehouse code conflicts', () => {
    expect(friendlyWorkspaceError('duplicate key uq_warehouses_company_code')).toMatch(/site code/)
  })
})

describe('workspace onboarding contracts', () => {
  it('scopes warehouse lookup by company in source', async () => {
    const { readFileSync } = await import('node:fs')
    const { fileURLToPath } = await import('node:url')
    const { dirname, join } = await import('node:path')
    const root = join(dirname(fileURLToPath(import.meta.url)))
    const src = readFileSync(join(root, 'workspace-onboarding.ts'), 'utf8')
    expect(src).toContain('userMayAccessWarehouse')
    expect(src).toContain('.eq(\'company_id\', companyId)')
    expect(src).toMatch(/finishWorkspace/)
  })
})