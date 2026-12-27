import { describe, it, expect } from 'vitest'
import { calculateSalary } from './salary-calculator.js'

const emp = {
  id: '1',
  emp_code: 'DDW001',
  name: 'Test',
  monthly_salary: 26000,
}

const settings = [
  { code: 'P', calc_type: 'present', fixed_amount: 0, multiplier: 1 },
  { code: 'A', calc_type: 'absent', fixed_amount: 0, multiplier: 1 },
  { code: 'H', calc_type: 'half', fixed_amount: 0, multiplier: 0.5 },
  { code: 'OT', calc_type: 'ot_fixed', fixed_amount: 300, multiplier: 1 },
  { code: '2P', calc_type: 'per_day_multiply', fixed_amount: 0, multiplier: 2 },
  { code: 'WO', calc_type: 'no_effect', fixed_amount: 0, multiplier: 1 },
]

describe('calculateSalary', () => {
  it('uses per-day = salary / 26 by default', () => {
    const r = calculateSalary({ employee: emp, records: [], settings })
    expect(r.perDay).toBe(1000)
    expect(r.totalWorkingDays).toBe(26)
  })

  it('honours a custom working-days divisor', () => {
    const r = calculateSalary({ employee: emp, records: [], settings, workingDays: 30 })
    expect(r.perDay).toBeCloseTo(26000 / 30)
    expect(r.totalWorkingDays).toBe(30)
  })

  it('deducts absents and half days', () => {
    const r = calculateSalary({
      employee: emp,
      records: [{ status: 'A' }, { status: 'A' }, { status: 'H' }],
      settings,
    })
    expect(r.absentDeduction).toBe(2000)
    expect(r.halfdayDeduction).toBe(500)
    expect(r.grossEarning).toBe(23500)
  })

  it('adds OT fixed and counts as present', () => {
    const r = calculateSalary({
      employee: emp,
      records: [{ status: 'OT' }, { status: 'OT' }],
      settings,
    })
    expect(r.bonusTotal).toBe(600)
    expect(r.presentDays).toBe(2)
    expect(r.grossEarning).toBe(26600)
  })

  it('applies 2P as extra per-day (extra days)', () => {
    const r = calculateSalary({
      employee: emp,
      records: [{ status: '2P' }, { status: '2P' }],
      settings,
    })
    expect(r.bonusTotal).toBe(2000)
    expect(r.extraDays).toBe(2)
  })

  it('adds additional work to payable', () => {
    const r = calculateSalary({
      employee: emp,
      records: [{ status: 'P' }],
      settings,
      additionalWork: 3500,
      advanceTotal: 810,
      otherDeductions: 0,
    })
    expect(r.grossEarning).toBe(26000)
    expect(r.additionalWork).toBe(3500)
    expect(r.payableAmount).toBe(26000 + 3500 - 810)
  })

  it('respects employee OT override', () => {
    const r = calculateSalary({
      employee: emp,
      records: [{ status: 'OT' }],
      settings,
      overrides: [{ type_code: 'OT', override_amount: 500, override_multiplier: null }],
    })
    expect(r.bonusTotal).toBe(500)
  })

  it('tracks paid / balance / overpaid', () => {
    const r = calculateSalary({
      employee: emp,
      records: [],
      settings,
      paidAmount: 10000,
    })
    expect(r.payableAmount).toBe(26000)
    expect(r.balanceAmount).toBe(16000)
  })
})
