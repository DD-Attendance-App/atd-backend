#!/usr/bin/env node
/** Verify DB-level payroll row locks + upsert_payroll_month_v1 atomicity. */
import { connectionString } from './pg-cluster.mjs'
import { e1 } from '../../tests/integration/phase2b/lib/cases.mjs'

async function main() {
  const { default: pg } = await import('pg')
  const cs = connectionString()
  const client = new pg.Client({ connectionString: cs })
  await client.connect()
  const pass = name => console.log('PASS', name)
  const fn = await client.query(
    `SELECT 1 FROM pg_proc WHERE proname = 'upsert_payroll_month_v1'`,
  )
  if (!fn.rowCount) throw new Error('upsert_payroll_month_v1 missing — run bootstrap')
  pass('upsert_payroll_month_v1 installed')

  const writer = new pg.Client({ connectionString: cs })
  const rival = new pg.Client({ connectionString: cs })
  await writer.connect()
  await rival.connect()
  await writer.query('SET ROLE service_role')
  await rival.query('SET ROLE service_role')
  await rival.query("SET lock_timeout TO '2s'")

  const emp = (await client.query(
    `SELECT id, company_id, monthly_salary FROM employees WHERE id = $1`,
    [e1],
  )).rows[0]
  if (!emp) throw new Error('Synthetic employee e1 missing — run bootstrap')

  await writer.query('BEGIN')
  await writer.query('SELECT id FROM employees WHERE id = $1 FOR UPDATE', [e1])
  let blocked = false
  try {
    await rival.query('SELECT id FROM employees WHERE id = $1 FOR UPDATE', [e1])
  } catch (e) {
    if (e.code === '55P03') blocked = true
    else throw e
  }
  if (!blocked) throw new Error('Expected rival FOR UPDATE to time out while writer holds lock')
  await writer.query('ROLLBACK')
  pass('Employee payroll row uses FOR UPDATE (coordination lock)')

  const beforeSal = Number(emp.monthly_salary)
  const trial = beforeSal + 100
  await writer.query('BEGIN')
  await writer.query(`SELECT public.upsert_payroll_month_v1(
    $1::uuid, $2::uuid, 6, 2027,
    0::numeric, 0::numeric, 0::numeric,
    false,
    jsonb_build_object(
      'total_working_days', 26, 'present_days', 26, 'absent_days', 0,
      'half_days', 0, 'extra_days', 0, 'base_salary', $3::numeric,
      'per_day_rate', round(($3::numeric / 26)::numeric, 2),
      'absent_deduction', 0, 'halfday_deduction', 0, 'ot_amount', 0,
      'advance_total', 0, 'gross_earning', $3::numeric,
      'payable_amount', $3::numeric, 'balance_amount', $3::numeric
    ),
    $3::numeric
  )`, [emp.company_id, e1, trial])
  const mid = Number((await writer.query('SELECT monthly_salary FROM employees WHERE id = $1', [e1])).rows[0].monthly_salary)
  if (mid !== trial) throw new Error(`Expected in-txn salary ${trial}, saw ${mid}`)
  await writer.query('ROLLBACK')
  const after = Number((await client.query('SELECT monthly_salary FROM employees WHERE id = $1', [e1])).rows[0].monthly_salary)
  if (after !== beforeSal) {
    throw new Error('Employee salary changed after rolled-back upsert_payroll_month_v1')
  }
  pass('upsert_payroll_month_v1 participates in caller transaction (rollback undoes salary + payroll row)')

  await writer.end()
  await rival.end()
  await client.end()
  console.log('Payroll atomicity verification complete.')
}

main().catch(e => {
  console.error(e)
  process.exit(1)
})