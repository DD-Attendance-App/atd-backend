const SENSITIVE_KEYS = /^(login_pin|pin|password|bank_|account_|ifsc|pan|aadhaar|credential|secret|token)/i

export function redactAuditValues(input: Record<string, unknown> | null | undefined): Record<string, unknown> | null {
  if (!input) return null
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(input)) {
    if (SENSITIVE_KEYS.test(k)) {
      out[k] = v == null ? null : '[redacted]'
      continue
    }
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      out[k] = redactAuditValues(v as Record<string, unknown>)
    } else {
      out[k] = v
    }
  }
  return out
}