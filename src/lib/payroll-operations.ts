import { getDb } from '../db/supabase.js'
import { requireOperationKey } from './expense-operations.js'

export function advanceCreateFingerprint(input: {
  employee_id: string
  amount: number
  date: string
  description?: string | null
  deduct_month: number
  deduct_year: number
}) {
  return JSON.stringify({
    employee_id: input.employee_id,
    amount: input.amount,
    date: input.date,
    description: input.description ?? null,
    deduct_month: input.deduct_month,
    deduct_year: input.deduct_year,
  })
}

export function payrollOperationHttpError(error: { message?: string; code?: string } | null | undefined) {
  const message = error?.message ?? ''
  if (/create_advance_payment_idempotent_v1|lock_payroll_operation_v1|list_recoverable_payroll_operations_v1|lookup_payroll_advance_operations_v1|function .* does not exist|PGRST202/i.test(message)) {
    return { status: 503, body: { error: 'Advance writes require the paired v26 migration.' } }
  }
  if (/Operation identifier was reused with different input/i.test(message) || error?.code === 'PT409') {
    return { status: 409, body: { error: message || 'Operation identifier was reused with different input' } }
  }
  if (/Employee is outside company scope/i.test(message) || error?.code === 'PT403') {
    return { status: 403, body: { error: message } }
  }
  if (/Operation identifier is required|Operation fingerprint is required|Company is required/i.test(message) || error?.code === 'PT400') {
    return { status: 400, body: { error: message } }
  }
  return null
}

export async function createAdvancePaymentIdempotent(params: {
  companyId: string
  operationKey: string
  fingerprint: string
  employeeId: string
  amount: number
  date: string
  description?: string | null
  deductMonth: number
  deductYear: number
}) {
  const operationKey = requireOperationKey(params.operationKey)
  const { data, error } = await getDb().rpc('create_advance_payment_idempotent_v1', {
    p_company_id: params.companyId,
    p_operation_key: operationKey,
    p_fingerprint: params.fingerprint,
    p_employee_id: params.employeeId,
    p_amount: params.amount,
    p_date: params.date,
    p_description: params.description ?? null,
    p_deduct_month: params.deductMonth,
    p_deduct_year: params.deductYear,
  })
  if (error) {
    const mapped = payrollOperationHttpError(error)
    if (mapped) throw Object.assign(new Error(mapped.body.error), { statusCode: mapped.status })
    throw error
  }
  const payload = data as { advance?: Record<string, unknown> }
  if (!payload?.advance) throw Object.assign(new Error('Advance write did not return a record.'), { statusCode: 500 })
  return payload.advance
}

export type PayrollAdvanceOperationRow = {
  workflow: 'advance_create'
  operation_key: string
  request_fingerprint: string
  status: 'pending' | 'completed' | 'failed'
  advance_id?: string | null
  result?: { advance?: Record<string, unknown> } | null
  last_error?: string | null
  updated_at?: string
}

export async function listRecoverablePayrollOperations(companyId: string, employeeId: string) {
  return getDb().rpc('list_recoverable_payroll_operations_v1', {
    p_company_id: companyId,
    p_employee_id: employeeId,
  })
}

export async function lookupPayrollAdvanceOperations(
  companyId: string,
  employeeId: string,
  fingerprint: string,
) {
  return getDb().rpc('lookup_payroll_advance_operations_v1', {
    p_company_id: companyId,
    p_employee_id: employeeId,
    p_fingerprint: fingerprint,
  })
}

export const CLIENT_UPDATE_REQUIRED_BODY = {
  error: 'This app version cannot record salary advances safely. Update the Attivro Android app (2.1.0 or newer) or refresh the website, then try again.',
  code: 'CLIENT_UPDATE_REQUIRED',
  update: {
    android_min_version_name: '2.1.0',
    android_min_version_code: 15,
    web: 'refresh',
  },
} as const