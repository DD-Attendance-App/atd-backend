const PRIVATE_KEY = /-----BEGIN (?:RSA )?PRIVATE KEY-----/
const SERVICE_ACCOUNT_JSON = /"private_key"\s*:/

/** Redact credential material before logging or error responses. */
export function redactSecrets(text: string): string {
  if (!text) return text
  if (PRIVATE_KEY.test(text) || SERVICE_ACCOUNT_JSON.test(text)) return '[redacted credential]'
  if (text.length > 400 && /firebase|service_account|client_email/i.test(text)) {
    return '[redacted credential]'
  }
  return text
}