import { describe, it, expect } from 'vitest'
import {
  SCHEMA_V25_EXPENSE_IDEMPOTENCY,
  SCHEMA_V26_ADVANCE_IDEMPOTENCY,
  checkPayrollSchemaCapabilities,
} from './schema-capabilities.js'

describe('checkPayrollSchemaCapabilities', () => {
  it('requires v25 and v26 markers', () => {
    const ok = checkPayrollSchemaCapabilities([
      'v7',
      SCHEMA_V25_EXPENSE_IDEMPOTENCY,
      SCHEMA_V26_ADVANCE_IDEMPOTENCY,
    ])
    expect(ok.ok).toBe(true)

    const missing = checkPayrollSchemaCapabilities(['v7', SCHEMA_V25_EXPENSE_IDEMPOTENCY])
    expect(missing.ok).toBe(false)
    expect(missing.v26_advance_idempotency).toBe(false)
  })
})