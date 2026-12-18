import { describe, expect, it } from 'vitest'
import { aggregateSalaryTotals } from './salary-totals.js'

describe('aggregateSalaryTotals', () => {
  it('matches payable − paid when no employee is overpaid', () => {
    const t = aggregateSalaryTotals([
      { payableAmount: 10000, paidAmount: 4000, balanceAmount: 6000, overpaidAmount: 0 },
      { payableAmount: 5000, paidAmount: 2000, balanceAmount: 3000, overpaidAmount: 0 },
    ])
    expect(t.balance).toBe(9000)
    expect(t.netUnsettled).toBe(9000)
    expect(t.overpaid).toBe(0)
  })

  it('balance exceeds netUnsettled when some rows are overpaid', () => {
    const t = aggregateSalaryTotals([
      { payableAmount: 22000, paidAmount: 22500, balanceAmount: 0, overpaidAmount: 500 },
      { payableAmount: 10000, paidAmount: 0, balanceAmount: 10000, overpaidAmount: 0 },
    ])
    expect(t.payable).toBe(32000)
    expect(t.paid).toBe(22500)
    expect(t.netUnsettled).toBe(9500)
    expect(t.balance).toBe(10000)
    expect(t.overpaid).toBe(500)
    expect(t.balance - t.netUnsettled).toBe(t.overpaid)
  })
})