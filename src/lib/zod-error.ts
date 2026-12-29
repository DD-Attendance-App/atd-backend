import type { ZodError } from 'zod'

export function zodValidationMessage(_error: ZodError, fallback = 'Check the submitted values.'): string {
  return fallback
}
