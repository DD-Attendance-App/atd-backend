import bcrypt from 'bcryptjs'

const ROUNDS = 10

/** True if value looks like a bcrypt hash */
export function isPinHashed(value: string | null | undefined): boolean {
  if (!value) return false
  return value.startsWith('$2a$') || value.startsWith('$2b$') || value.startsWith('$2y$')
}

export async function hashPin(pin: string): Promise<string> {
  return bcrypt.hash(String(pin).trim(), ROUNDS)
}

/**
 * Verify PIN against stored value.
 * Supports legacy plaintext PINs (varchar(4) era) and bcrypt hashes.
 */
export async function verifyPin(
  pin: string,
  stored: string | null | undefined,
): Promise<boolean> {
  if (!stored) return false
  const trimmed = String(pin).trim()
  if (isPinHashed(stored)) {
    return bcrypt.compare(trimmed, stored)
  }
  return String(stored).trim() === trimmed
}

export function isValidPinFormat(pin: string): boolean {
  return /^\d{4,6}$/.test(pin)
}

/** Coerce WebView/JSON numeric PINs to digit strings. */
export function normalizePinInput(pin: unknown): string {
  return String(pin ?? '').replace(/\D/g, '').slice(0, 6)
}
