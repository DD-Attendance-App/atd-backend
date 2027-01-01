import { describe, expect, it } from 'vitest'
import {
  AUTOMATION_JOB_MAX_RETRIES,
  automationRetryDelayMs,
  buildAutomationJobFailure,
  isAutomationFailureRetryable,
  sanitizeJobPayload,
} from './automation-job-retry.js'

describe('automation job retry metadata', () => {
  it('backs off exponentially with a cap', () => {
    expect(automationRetryDelayMs(0)).toBe(60_000)
    expect(automationRetryDelayMs(1)).toBe(120_000)
    expect(automationRetryDelayMs(10)).toBe(3_600_000)
  })

  it('increments retry_count and schedules next_retry_at', () => {
    const first = buildAutomationJobFailure(null, {
      error: 'Active attendance code WO is required for auto-mark',
      failure_code: 'AUTO_MARK_MISSING_CODE',
      job_type: 'auto_mark',
      run_key: '2026-12-27:site',
      retryable: true,
    })
    expect(first.retry_count).toBe(1)
    expect(first.failure_class).toBe('retryable')
    expect(first.next_retry_at).toBeTruthy()

    const second = buildAutomationJobFailure(first, {
      error: 'still missing',
      failure_code: 'AUTO_MARK_MISSING_CODE',
      job_type: 'auto_mark',
      run_key: '2026-12-27:site',
      retryable: true,
    })
    expect(second.retry_count).toBe(2)
  })

  it('marks permanent after max retries', () => {
    const prior = { retry_count: AUTOMATION_JOB_MAX_RETRIES - 1 }
    const done = buildAutomationJobFailure(prior, {
      error: 'still missing',
      failure_code: 'AUTO_MARK_MISSING_CODE',
      job_type: 'auto_mark',
      run_key: 'k',
      retryable: true,
    })
    expect(done.failure_class).toBe('permanent')
    expect(done.next_retry_at).toBeNull()
  })

  it('treats config and transient errors as retryable until exhausted', () => {
    expect(isAutomationFailureRetryable('AUTO_MARK_MISSING_CODE')).toBe(true)
    expect(isAutomationFailureRetryable('AUTO_MARK_RPC', 'PT503 lock')).toBe(true)
    expect(isAutomationFailureRetryable('OTHER', 'database timeout')).toBe(true)
  })

  it('redacts secret-like fields', () => {
    const out = sanitizeJobPayload({
      error: 'x',
      SUPABASE_SERVICE_ROLE_KEY: 'super-secret-long-value',
    }) as Record<string, unknown>
    expect(out.SUPABASE_SERVICE_ROLE_KEY).toBe('[redacted]')
  })
})