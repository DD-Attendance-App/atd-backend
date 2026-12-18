import { describe, expect, it } from 'vitest'
import { aggregateSalaryTotals } from '../lib/salary-totals.js'

/** Dashboard KPI balanceDue must match Salary list totals.balance (computed per employee). */
describe('dashboard salary outstanding contract', () => {
  it('aggregates outstanding balance like the Salary page totals row', () => {
    const rows = [
      { payableAmount: 10000, paidAmount: 4000, balanceAmount: 6000, overpaidAmount: 0 },
      { payableAmount: 8000, paidAmount: 8000, balanceAmount: 0, overpaidAmount: 0 },
      { payableAmount: 5000, paidAmount: 5500, balanceAmount: 0, overpaidAmount: 500 },
    ]
    const totals = aggregateSalaryTotals(rows)
    expect(totals.balance).toBe(6000)
    expect(totals.netUnsettled).toBe(23000 - 17500)
  })
})