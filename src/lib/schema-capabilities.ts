/** Read-only markers in public.atd_schema_version (see migrations/v25, v26). */
export const SCHEMA_V25_EXPENSE_IDEMPOTENCY = 'v25-expense-operation-idempotency'
export const SCHEMA_V26_ADVANCE_IDEMPOTENCY = 'v26-advance-operation-idempotency'

export type PayrollSchemaCapabilities = {
  ok: boolean
  v25_expense_idempotency: boolean
  v26_advance_idempotency: boolean
  reason?: string
}

export function checkPayrollSchemaCapabilities(versions: string[]): PayrollSchemaCapabilities {
  const v25 = versions.includes(SCHEMA_V25_EXPENSE_IDEMPOTENCY)
  const v26 = versions.includes(SCHEMA_V26_ADVANCE_IDEMPOTENCY)
  if (!v25 || !v26) {
    const missing: string[] = []
    if (!v25) missing.push('v25')
    if (!v26) missing.push('v26')
    return {
      ok: false,
      v25_expense_idempotency: v25,
      v26_advance_idempotency: v26,
      reason: `missing_schema_capabilities:${missing.join(',')}`,
    }
  }
  return { ok: true, v25_expense_idempotency: true, v26_advance_idempotency: true }
}