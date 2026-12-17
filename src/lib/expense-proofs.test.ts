import { describe, expect, it } from 'vitest'
import {
  assertSafeStorageSegment,
  buildExpenseProofPath,
  storagePathAllowedForCompany,
} from './expense-proofs.js'

const CO_A = '11111111-1111-4111-8111-111111111111'
const CO_B = '22222222-2222-4222-8222-222222222222'
const TRIP = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

describe('P1-C12 storage path security', () => {
  it('builds tenant-prefixed paths', () => {
    const p = buildExpenseProofPath({
      companyId: CO_A,
      tripId: TRIP,
      kind: 'fund',
      filename: 'slip.png',
    })
    expect(p.startsWith(`c/${CO_A}/${TRIP}/fund/`)).toBe(true)
    expect(p).toContain('slip.png')
  })

  it('rejects path injection', () => {
    expect(() => assertSafeStorageSegment('../etc', 'x')).toThrow()
    expect(() => assertSafeStorageSegment('a/b', 'x')).toThrow()
    expect(() => assertSafeStorageSegment('not-a-uuid', 'x')).toThrow()
  })

  it('blocks cross-company object paths', () => {
    const pathA = `c/${CO_A}/${TRIP}/fund/1-x.png`
    expect(storagePathAllowedForCompany(pathA, CO_A)).toBe(true)
    expect(storagePathAllowedForCompany(pathA, CO_B)).toBe(false)
    expect(storagePathAllowedForCompany(`c/${CO_B}/x`, CO_A)).toBe(false)
  })
})
