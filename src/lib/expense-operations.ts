import { createHash } from 'node:crypto'
import { getDb } from '../db/supabase.js'

export const OPERATION_KEY_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export function requireOperationKey(value: unknown): string {
  if (typeof value !== 'string' || !OPERATION_KEY_RE.test(value.trim())) {
    throw Object.assign(new Error('A valid operation identifier is required.'), { statusCode: 400 })
  }
  return value.trim().toLowerCase()
}

export function tripCreateFingerprint(input: {
  employee_id: string
  category?: string | null
  title: string
  location?: string | null
  start_date: string
  end_date?: string | null
  notes?: string | null
  created_by_name?: string | null
  expects_fund?: boolean
}) {
  return JSON.stringify({
    employee_id: input.employee_id,
    category: input.category ?? 'trip',
    title: input.title.trim(),
    location: input.location ?? null,
    start_date: input.start_date,
    end_date: input.end_date ?? null,
    notes: input.notes ?? null,
    created_by_name: input.created_by_name ?? null,
    expects_fund: Boolean(input.expects_fund),
  })
}

export function fundEntryFingerprint(input: {
  trip_id: string
  amount: number
  given_date?: string | null
  given_by: string
  notes?: string | null
  payment_method?: string | null
  proof_url?: string | null
  proof_name?: string | null
}) {
  return JSON.stringify({
    trip_id: input.trip_id,
    amount: input.amount,
    given_date: input.given_date ?? null,
    given_by: input.given_by.trim(),
    notes: input.notes ?? null,
    payment_method: input.payment_method ?? 'cash',
    proof_url: input.proof_url ?? null,
    proof_name: input.proof_name ?? null,
  })
}

export function proofUploadFingerprint(input: {
  trip_id: string
  kind: string
  filename: string
  buffer: Buffer
}) {
  return createHash('sha256')
    .update(input.trip_id)
    .update('\n')
    .update(input.kind)
    .update('\n')
    .update(input.filename)
    .update('\n')
    .update(input.buffer)
    .digest('hex')
}

export function expenseOperationHttpError(error: { message?: string; code?: string } | null | undefined) {
  const message = error?.message ?? ''
  if (/create_expense_trip_idempotent_v1|create_expense_fund_idempotent_v1|begin_expense_proof_v1|complete_expense_proof_v1|list_recoverable_expense_operations_v1|function .* does not exist|PGRST202/i.test(message)) {
    return { status: 503, body: { error: 'Expense writes require the paired v25 migration.' } }
  }
  if (/Operation identifier was reused with different input/i.test(message) || error?.code === 'PT409') {
    return { status: 409, body: { error: message || 'Operation identifier was reused with different input' } }
  }
  if (/Employee is outside company scope|Trip is outside company scope/i.test(message) || error?.code === 'PT403') {
    return { status: 403, body: { error: message } }
  }
  if (/Trip not found|Proof operation not found/i.test(message) || error?.code === 'PT404') {
    return { status: 404, body: { error: message } }
  }
  if (/Operation identifier is required|Operation fingerprint is required|Company is required|Trip is not open/i.test(message) || error?.code === 'PT400') {
    return { status: 400, body: { error: message } }
  }
  return null
}

export async function createExpenseTripIdempotent(params: {
  companyId: string
  operationKey: string
  fingerprint: string
  employeeId: string
  category: string
  title: string
  location: string | null
  startDate: string
  endDate: string | null
  notes: string | null
  createdByName: string | null
  expectsFund: boolean
}) {
  return getDb().rpc('create_expense_trip_idempotent_v1', {
    p_company_id: params.companyId,
    p_operation_key: params.operationKey,
    p_fingerprint: params.fingerprint,
    p_employee_id: params.employeeId,
    p_category: params.category,
    p_title: params.title,
    p_location: params.location,
    p_start_date: params.startDate,
    p_end_date: params.endDate,
    p_notes: params.notes,
    p_created_by_name: params.createdByName,
    p_expects_fund: params.expectsFund,
  })
}

export async function createExpenseFundIdempotent(params: {
  companyId: string
  operationKey: string
  fingerprint: string
  tripId: string
  amount: number
  givenDate: string | null
  givenBy: string
  notes: string | null
  paymentMethod: string
  proofUrl: string | null
  proofName: string | null
  parentKey: string | null
}) {
  return getDb().rpc('create_expense_fund_idempotent_v1', {
    p_company_id: params.companyId,
    p_operation_key: params.operationKey,
    p_fingerprint: params.fingerprint,
    p_trip_id: params.tripId,
    p_amount: params.amount,
    p_given_date: params.givenDate,
    p_given_by: params.givenBy,
    p_notes: params.notes,
    p_payment_method: params.paymentMethod,
    p_proof_url: params.proofUrl,
    p_proof_name: params.proofName,
    p_parent_key: params.parentKey,
  })
}

export async function beginExpenseProof(params: {
  companyId: string
  operationKey: string
  fingerprint: string
  tripId: string
  parentKey: string | null
}) {
  return getDb().rpc('begin_expense_proof_v1', {
    p_company_id: params.companyId,
    p_operation_key: params.operationKey,
    p_fingerprint: params.fingerprint,
    p_trip_id: params.tripId,
    p_parent_key: params.parentKey,
  })
}

export async function completeExpenseProof(params: {
  companyId: string
  operationKey: string
  fingerprint: string
  result: Record<string, unknown>
}) {
  return getDb().rpc('complete_expense_proof_v1', {
    p_company_id: params.companyId,
    p_operation_key: params.operationKey,
    p_fingerprint: params.fingerprint,
    p_result: params.result,
  })
}

export async function listRecoverableExpenseOperations(companyId: string) {
  return getDb().rpc('list_recoverable_expense_operations_v1', {
    p_company_id: companyId,
  })
}
