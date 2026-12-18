export type SalaryTotalsInput = {
  payableAmount: number
  paidAmount: number
  balanceAmount: number
  overpaidAmount: number
}

/** Aggregate list totals; balance is sum of per-employee outstanding (not payable − paid when overpayments exist). */
export function aggregateSalaryTotals(rows: SalaryTotalsInput[]) {
  const payable = rows.reduce((s, r) => s + r.payableAmount, 0)
  const paid = rows.reduce((s, r) => s + r.paidAmount, 0)
  const balance = rows.reduce((s, r) => s + r.balanceAmount, 0)
  const overpaid = rows.reduce((s, r) => s + r.overpaidAmount, 0)
  const netUnsettled = payable - paid
  return { payable, paid, balance, overpaid, netUnsettled }
}