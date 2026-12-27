import { describe, expect, it } from 'vitest'
import { DEFAULT_SALARY_WORKING_DAYS, normalizeSalaryWorkingDays } from './salary-divisor.js'

describe('normalizeSalaryWorkingDays', () => {
  it('defaults invalid values to 26', () => {
    expect(normalizeSalaryWorkingDays(undefined)).toBe(DEFAULT_SALARY_WORKING_DAYS)
    expect(normalizeSalaryWorkingDays(0)).toBe(DEFAULT_SALARY_WORKING_DAYS)
    expect(normalizeSalaryWorkingDays(99)).toBe(DEFAULT_SALARY_WORKING_DAYS)
  })

  it('accepts 1–31', () => {
    expect(normalizeSalaryWorkingDays(30)).toBe(30)
    expect(normalizeSalaryWorkingDays('28')).toBe(28)
  })
})