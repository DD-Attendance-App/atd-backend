import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  adminAvatarAllowed,
  avatarPathForAdmin,
  avatarPathForEmployee,
  employeeAvatarAllowed,
  googleAvatarFromMetadata,
  missingAvatarColumn,
} from './profile-avatars.js'

const uid = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const cid = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const eid = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'

describe('profile-avatars paths', () => {
  it('scopes admin and employee objects', () => {
    const adminPath = avatarPathForAdmin(uid, 'jpg')
    expect(adminPath).toBe(`admin/${uid}/avatar.jpg`)
    expect(adminAvatarAllowed(adminPath, uid)).toBe(true)
    expect(adminAvatarAllowed(adminPath, eid)).toBe(false)

    const empPath = avatarPathForEmployee(cid, eid, 'jpg')
    expect(empPath).toBe(`c/${cid}/employees/${eid}/avatar.jpg`)
    expect(employeeAvatarAllowed(empPath, cid, eid)).toBe(true)
    expect(employeeAvatarAllowed(empPath, cid, uid)).toBe(false)
  })

  it('does not return hashes from public employee mapping contract', () => {
    const src = readFileSync(new URL('../routes/employees.ts', import.meta.url), 'utf8')
    expect(src).toContain('has_pin: Boolean(row.login_pin)')
    expect(src).toMatch(/const \{ login_pin: _, \.\.\.rest \} = row/)
    expect(src).toMatch(/if \(pin\) patch\.login_pin = await hashPin\(pin\)/)
  })

  it('rejects traversal ids', () => {
    expect(() => avatarPathForAdmin('../x', 'jpg')).toThrow()
    expect(() => avatarPathForEmployee(cid, 'not-a-uuid', 'jpg')).toThrow()
  })

  it('accepts https Google avatars only', () => {
    expect(googleAvatarFromMetadata({ avatar_url: 'https://lh3.googleusercontent.com/a' })).toMatch(/^https:/)
    expect(googleAvatarFromMetadata({ picture: 'http://evil' })).toBeNull()
    expect(googleAvatarFromMetadata({})).toBeNull()
  })

  it('detects missing column errors', () => {
    expect(missingAvatarColumn('column avatar_storage_path does not exist')).toBe(true)
    expect(missingAvatarColumn('duplicate key')).toBe(false)
  })

  it('ships a numbered v16 migration instead of a review-only snippet', () => {
    const sql = readFileSync(new URL('../../migrations/v16-profile-avatars.sql', import.meta.url), 'utf8')
    expect(sql).toContain('avatar_storage_path')
    expect(sql).toContain('profile-avatars')
    expect(sql).toContain('v16-profile-avatars')
    const route = readFileSync(new URL('../routes/profile-avatars.ts', import.meta.url), 'utf8')
    expect(route).toContain('migrations/v16-profile-avatars.sql')
    expect(route).not.toContain('snippets/profile-avatars.sql')
  })
})