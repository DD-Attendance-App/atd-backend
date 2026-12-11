import { describe, it, expect } from 'vitest'
import { signEmpToken, verifyEmpToken } from './emp-jwt.js'

describe('emp JWT', () => {
  it('signs and verifies employee token', async () => {
    const token = await signEmpToken({ emp_id: 'emp-1', emp_code: 'DDW001' })
    const payload = await verifyEmpToken(token)
    expect(payload.typ).toBe('employee')
    expect(payload.emp_id).toBe('emp-1')
    expect(payload.emp_code).toBe('DDW001')
    expect(payload.role).toBe('employee')
  })
})
