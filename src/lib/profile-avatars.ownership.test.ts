import { describe, expect, it } from 'vitest'
import { avatarOwnedBy, avatarPathForAdmin, avatarPathForEmployee } from './profile-avatars.js'

const admin = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const other = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const company = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const employee = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'

describe('avatar ownership', () => {
  it('rejects signing another user or company photo', () => {
    expect(avatarOwnedBy(avatarPathForAdmin(admin, 'jpg'), { kind: 'admin', userId: admin })).toBe(true)
    expect(avatarOwnedBy(avatarPathForAdmin(admin, 'jpg'), { kind: 'admin', userId: other })).toBe(false)
    expect(avatarOwnedBy(
      avatarPathForEmployee(company, employee, 'png'),
      { kind: 'employee', companyId: company, employeeId: employee },
    )).toBe(true)
    expect(avatarOwnedBy(
      avatarPathForEmployee(company, employee, 'png'),
      { kind: 'employee', companyId: other, employeeId: employee },
    )).toBe(false)
  })
})
