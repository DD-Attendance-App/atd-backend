/** Map Postgres PT409 payroll / lock signals to HTTP conflict responses. */
export function payrollWriteHttpError(error: { code?: string; message?: string }) {
  const message = error.message ?? 'Payroll conflict'
  if (/finalized payroll/i.test(message)) {
    return {
      status: 409,
      body: { error: 'Finalized payroll cannot be changed. Reopen the month first.', reason: 'finalized' },
    }
  }
  if (error.code !== 'PT409') return null
  if (/busy|recalculate payroll/i.test(message)) {
    return {
      status: 409,
      body: {
        error: 'Payroll is being saved elsewhere. Reload and recalculate before retrying.',
        reason: 'busy',
      },
    }
  }
  if (/finalized/i.test(message)) {
    return {
      status: 409,
      body: { error: 'Finalized payroll cannot be changed. Reopen the month first.', reason: 'finalized' },
    }
  }
  return { status: 409, body: { error: message, reason: 'conflict' } }
}