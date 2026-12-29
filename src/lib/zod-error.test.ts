import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { zodValidationMessage } from './zod-error.js'

describe('zodValidationMessage', () => {
  it('returns a string instead of a flatten object', () => {
    const parsed = z.object({ month: z.number() }).safeParse({ month: 'x' })
    expect(parsed.success).toBe(false)
    if (parsed.success) return
    expect(zodValidationMessage(parsed.error)).toBe('Check the submitted values.')
  })
})
