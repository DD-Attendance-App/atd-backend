import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { compatibilityInputs, fixture, hostedAttendanceShape, checkLayout } from './lib/compatibility.mjs'
import { readInputs } from './lib/inputs.mjs'
import { forwardInputs } from './lib/post-v7b.mjs'

const sql=compatibilityInputs().forward
const times=part=>sql.split(part).length-1

test('Compatibility mode keeps the forward guards, one outer commit and the exact prior v7 function',()=>{
  const f=forwardInputs()
  assert.ok(sql.startsWith(f.forward.split('\nCOMMIT;')[0]))
  assert.equal(sql.match(/^BEGIN;$/gm).length,1)
  assert.equal(sql.match(/^COMMIT;$/gm).length,1)
  assert.ok(sql.trimEnd().endsWith('COMMIT;'))
  assert.ok(sql.indexOf('Requires the disposable Attivro runner') < sql.indexOf('ALTER TABLE'))
  const prior=readInputs().v7.split('CREATE OR REPLACE FUNCTION enforce_child_employee_same_company()\nRETURNS TRIGGER AS $$')[1].split('$$ LANGUAGE plpgsql;')[0]
  assert.equal(sql.split('$prior$')[1],prior)
  assert.equal(times('CREATE OR REPLACE FUNCTION public.enforce_child_employee_same_company'),1)
  assert.equal(times('CREATE FUNCTION public.'),6)
  assert.equal(times('FROM PUBLIC, anon, authenticated;'),2)
  assert.doesNotMatch(sql,/ALTER TABLE public\.attendance_records ALTER COLUMN ot_hours|GRANT .* ON public\.monthly_salary/i)
})
test('The post-v7b hosted-equivalent shape is documented separately from the seed fixture',async()=>{
  const shape=[]
  await hostedAttendanceShape({query:async s=>shape.push(s)})
  assert.match(shape[0],/ADD COLUMN IF NOT EXISTS marked_by uuid REFERENCES public.user_profiles\(id\)/)
  assert.match(shape[0],/ALTER COLUMN ot_hours SET DEFAULT 0/)
  const statements=[]
  await fixture({query:async s=>{
    statements.push(s)
    if (/information_schema.columns/.test(s)) return { rows: [{ n: 3 }] }
    return { rows: [] }
  }})
  assert.match(statements[1],/NULL,NULL,DEFAULT/)
  assert.match(statements[1],/keep this note/)
  assert.doesNotMatch(statements.join('\n'),/ALTER TABLE public\.attendance_records/)
})
test('Manual clear accepts zero without ignoring nonzero hours, attribution or future metadata',()=>{
  const guard=sql.split("IF change.op = 'clear' AND (")[1].split("THEN RAISE SQLSTATE 'PT409'")[0]
  assert.match(guard,/current_row.notes IS NOT NULL OR current_row.marked_by IS NOT NULL/)
  assert.match(guard,/coalesce\(current_row.ot_hours,0\) <> 0/)
  assert.doesNotMatch(guard,/current_row.ot_hours IS NOT NULL/)
  assert.match(guard,/jsonb_strip_nulls/)
  const ignored=guard.split('ARRAY[')[1].split(']')[0]
  assert.ok(ignored.includes("'ot_hours'"))
  assert.doesNotMatch(ignored,/marked_by|notes/)
  assert.match(guard,/confrelid = 'public.attendance_records'/)
  assert.match(sql,/saved.marked_by IS DISTINCT FROM previous.marked_by/)
})
test('Both attendance RPCs require the employee guard before checking finalized payroll',()=>{
  assert.equal(times('LOCK TABLE public.monthly_salary IN SHARE MODE'),0)
  assert.equal(times('LOCK TABLE public.monthly_salary IN ROW EXCLUSIVE MODE'),2)
  assert.equal(times('BEFORE INSERT OR UPDATE OR DELETE ON public.monthly_salary'),1)
  assert.match(sql,/WHERE e.id IN \(previous_employee,next_employee\)\s+ORDER BY e.id FOR NO KEY UPDATE NOWAIT/)
  assert.match(sql,/WHEN lock_not_available THEN\s+RAISE SQLSTATE 'PT409'/)
  for (const name of ['save_attendance_day_v1','review_attendance_request_v1']) {
    const body=sql.split('CREATE FUNCTION public.'+name+'(')[1].split('END;\n$$;')[0]
    const guard=body.indexOf('Payroll lock prerequisite unavailable')
    const employee=body.indexOf('FROM public.employees')
    assert.ok(guard>0 && employee>guard && body.indexOf('m.is_finalized')>employee)
    assert.match(body,/tgname='lock_salary_employee_v1'/)
    assert.match(body,/tgtype=31/)
    assert.match(body,/read committed/)
  }
})
test('The layout check detects a changed original value after migration',async()=>{
  const before={original:[{marked_by:'reviewer'},{ot_hours:0}],revision:false,functions:0,child:'prior'}
  const after={original:[{marked_by:null},{ot_hours:0}],revision:true,functions:6,child:'FROM public.employees '}
  await assert.rejects(checkLayout({query:async()=>({rows:[after]})},before,assert.fail),assert.AssertionError)
})
test('External targets are rejected in compatibility mode',()=>{
  const file=fileURLToPath(new URL('run-isolated-audit.mjs',import.meta.url))
  const r=spawnSync(process.execPath,[file,'--compat'],{encoding:'utf8',timeout:15000,
    env:{...process.env,PHASE2B_DATABASE_URL:'postgresql://invalid.invalid/phase2b_disposable'}})
  assert.equal(r.status,1)
  assert.match(r.stderr,/Refusing supplied/)
  assert.doesNotMatch(r.stderr,/invalid\.invalid/)
})
