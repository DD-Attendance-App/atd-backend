import { describe, expect, it } from 'vitest'
import { payrollWriteHttpError } from './payroll-conflict.js'

describe('payrollWriteHttpError', () => {
  it('maps employee busy locks to 409 busy', () => {
    const r = payrollWriteHttpError({ code: 'PT409', message: 'Employee busy. Reload and recalculate payroll.' })
    expect(r).toMatchObject({ status: 409, body: { reason: 'busy' } })
  })

  it('maps finalized payroll signals', () => {
    const r = payrollWriteHttpError({ code: 'PT409', message: 'Finalized payroll' })
    expect(r).toMatchObject({ status: 409, body: { reason: 'finalized' } })
  })

  it('ignores non-PT409 errors', () => {
    expect(payrollWriteHttpError({ code: '23505', message: 'duplicate' })).toBeNull()
  })

  it('maps finalized payroll even when the driver omits PT409', () => {
    const r = payrollWriteHttpError({ code: 'P0001', message: 'Finalized payroll' })
    expect(r).toMatchObject({ status: 409, body: { reason: 'finalized' } })
  })
})