import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { backendRoot } from './lib/paths.mjs'
import { A, e1 } from './lib/cases.mjs'

export async function testPayrollDivisorFinalization(ctx) {
  const { observer, pass } = ctx
  const file = join(backendRoot, 'migrations/v7c-payroll-divisor.sql')
  const sql = readFileSync(file, 'utf8').replace(/\r\n/g, '\n')
  const pin = createHash('sha256').update(sql).digest('hex')
  // Pin prevents silent drift; update when migration is intentionally edited.
  assert.equal(pin, 'bf839b3858d5bbd952e7b7234885b5b7f8bf2fbee43cbe53bfae1f37c37114d3')
  await observer.query(sql)

  const col = await observer.query(
    `SELECT column_default, (SELECT salary_working_days FROM companies WHERE id=$1) AS days
     FROM information_schema.columns
     WHERE table_schema='public' AND table_name='companies' AND column_name='salary_working_days'`,
    [A],
  )
  assert.equal(col.rows[0].days, 26)
  await observer.query('UPDATE companies SET salary_working_days=30 WHERE id=$1', [A])
  const perDay = (await observer.query(
    'SELECT (30000::numeric / salary_working_days) AS rate FROM companies WHERE id=$1',
    [A],
  )).rows[0].rate
  assert.equal(Number(perDay), 1000)
  pass('v7c divisor column applies and changes per-day math')

  await observer.query(
    `INSERT INTO monthly_salary (
      employee_id, company_id, month, year, is_finalized, total_working_days, base_salary, per_day_rate,
      gross_earning, payable_amount, paid_amount, balance_amount, advance_total, extra_work_amount,
      other_deductions, present_days, absent_days
    ) VALUES ($1,$2,6,2027,true,30,30000,1000,29000,28500,28000,500,0,0,0,28,2)
    ON CONFLICT (employee_id,month,year) DO UPDATE SET is_finalized=EXCLUDED.is_finalized,
      payable_amount=EXCLUDED.payable_amount`,
    [e1, A],
  )
  await observer.query(
    `INSERT INTO attendance_records(employee_id,company_id,date,month,year,status)
     VALUES ($1,$2,'2027-06-15',6,2027,'A') ON CONFLICT DO NOTHING`,
    [e1, A],
  )
  const snap = (await observer.query(
    'SELECT payable_amount, is_finalized FROM monthly_salary WHERE employee_id=$1 AND month=6 AND year=2027',
    [e1],
  )).rows[0]
  assert.equal(snap.is_finalized, true)
  assert.equal(Number(snap.payable_amount), 28500)
  pass('Finalized monthly_salary snapshot remains stored while attendance changes')
}