import { describe, expect, it } from 'vitest'
import { buildPayrollPreviewFingerprint } from './payroll-preview-fingerprint.js'

describe('buildPayrollPreviewFingerprint', () => {
  it('changes when advances or divisor change', () => {
    const base = {
      attendance: [{ date: '2026-04-01', status: 'P', updated_at: 't1' }],
      advances: [{ id: 'a1', amount: 100 }],
      settings: [{ code: 'P', calc_type: 'present', fixed_amount: 0, multiplier: 1 }],
      overrides: [],
      salaryWorkingDays: 26,
      employeeMonthlySalary: 26000,
    }
    const a = buildPayrollPreviewFingerprint(base)
    const b = buildPayrollPreviewFingerprint({
      ...base,
      advances: [{ id: 'a1', amount: 200 }],
    })
    const c = buildPayrollPreviewFingerprint({ ...base, salaryWorkingDays: 30 })
    expect(a).not.toBe(b)
    expect(a).not.toBe(c)
  })
})