import { describe, expect, it } from 'vitest'
import {
  assertSafeStorageSegment,
  buildExpenseProofPath,
  extractExpenseProofPath,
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

  it('reuses a deterministic path for the same operation identifier', () => {
    const operationKey = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
    const first = buildExpenseProofPath({
      companyId: CO_A, tripId: TRIP, kind: 'fund', filename: 'slip.png', operationKey,
    })
    const second = buildExpenseProofPath({
      companyId: CO_A, tripId: TRIP, kind: 'fund', filename: 'slip.png', operationKey,
    })
    expect(first).toBe(second)
    expect(first).toContain(operationKey)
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

  it('extracts company-scoped proof paths from stored refs and signed URLs', () => {
    const pathA = `c/${CO_A}/${TRIP}/fund/1-x.png`
    expect(extractExpenseProofPath(`storage://expense-proofs/${pathA}`)).toBe(pathA)
    expect(extractExpenseProofPath(pathA)).toBe(pathA)
    expect(extractExpenseProofPath(`https://example.test/storage/v1/object/sign/expense-proofs/${pathA}?token=abc`)).toBe(pathA)
    expect(extractExpenseProofPath('https://evil.test/proof.png')).toBe(null)
  })
})
