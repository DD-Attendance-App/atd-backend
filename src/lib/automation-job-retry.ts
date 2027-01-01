/** Bounded retry metadata stored in automation_job_runs.result (JSONB). */

export const AUTOMATION_JOB_MAX_RETRIES = 12
const BASE_DELAY_MS = 60_000
const MAX_DELAY_MS = 3_600_000

export type AutomationFailureClass = 'retryable' | 'permanent'

const TRANSIENT_ERROR = /timeout|PT503|ECONNRESET|fetch failed|network|database_unreachable/i

/** Configuration errors retry until max_retries, then permanent until operator reset. */
export function isAutomationFailureRetryable(failureCode: string, error?: string): boolean {
  switch (failureCode) {
    case 'AUTO_MARK_MISSING_CODE':
    case 'AUTO_MARK_INVALID_CALC_TYPE':
    case 'AUTO_MARK_READ_FAILED':
    case 'AUTO_MARK_VERIFY':
    case 'AUTO_MARK_RPC':
    case 'AUTO_MARK_EXCEPTION':
    case 'AUTO_MARK_EXECUTION':
    case 'REMINDERS_PUSH_FAILED':
    case 'JOB_EXCEPTION':
      return true
    default:
      return Boolean(error && TRANSIENT_ERROR.test(error))
  }
}

export function automationRetryDelayMs(retryCount: number): number {
  const attempt = Math.max(0, retryCount)
  return Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** Math.min(attempt, 6))
}

export function nextAutomationRetryAt(retryCount: number, fromMs: number = Date.now()): string {
  return new Date(fromMs + automationRetryDelayMs(retryCount)).toISOString()
}

/** Strip secrets and trim noisy provider payloads from job results. */
export function sanitizeJobPayload(value: unknown, depth = 0): unknown {
  if (depth > 6) return '[truncated]'
  if (value == null) return value
  if (typeof value === 'string') {
    if (/key|secret|token|password|authorization/i.test(value) && value.length > 20) {
      return '[redacted]'
    }
    return value.length > 500 ? `${value.slice(0, 500)}…` : value
  }
  if (Array.isArray(value)) {
    return value.slice(0, 50).map(v => sanitizeJobPayload(v, depth + 1))
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (/secret|token|password|service_role|jwt/i.test(k)) {
        out[k] = '[redacted]'
      } else {
        out[k] = sanitizeJobPayload(v, depth + 1)
      }
    }
    return out
  }
  return value
}

export function buildAutomationJobFailure(
  prior: Record<string, unknown> | null | undefined,
  fields: {
    error: string
    failure_code: string
    job_type: string
    run_key: string
    company_id?: string
    retryable?: boolean
    detail?: Record<string, unknown>
  },
): Record<string, unknown> {
  const prevRetry = Number(prior?.retry_count ?? 0)
  const retry_count = prevRetry + 1
  const forcePermanent = fields.retryable === false
  const exhausted = retry_count >= AUTOMATION_JOB_MAX_RETRIES
  const failure_class: AutomationFailureClass =
    forcePermanent || exhausted ? 'permanent' : 'retryable'

  const payload: Record<string, unknown> = {
    error: fields.error,
    failure_code: fields.failure_code,
    job_type: fields.job_type,
    run_key: fields.run_key,
    retry_count,
    max_retries: AUTOMATION_JOB_MAX_RETRIES,
    failure_class,
    ...fields.detail,
  }
  if (fields.company_id) payload.company_id = fields.company_id
  if (failure_class === 'retryable') {
    payload.next_retry_at = nextAutomationRetryAt(retry_count)
  } else {
    payload.next_retry_at = null
  }
  return sanitizeJobPayload(payload) as Record<string, unknown>
}