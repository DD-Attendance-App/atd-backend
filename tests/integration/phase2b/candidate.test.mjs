import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { candidateInputs } from './lib/candidate-inputs.mjs'
import { readInputs } from './lib/inputs.mjs'
import { comparePolicy, reviewRoles } from './lib/candidate-policy.mjs'
import { probeTrigger } from './lib/verify-migrations.mjs'

test('Four pinned drafts, one guarded transaction per file and the original v7b body',()=>{
  const src=readInputs()
  const drafts=candidateInputs()
  assert.equal(Object.keys(drafts).length,4)
  for(const sql of Object.values(drafts)){
    assert.equal(sql.match(/^BEGIN;$/gm)?.length,1)
    assert.equal(sql.match(/^COMMIT;$/gm)?.length,1)
    assert.ok(sql.trimEnd().endsWith('COMMIT;'))
    assert.ok(sql.includes('Requires the local Phase 2B runner'))
    assert.ok(sql.includes("inet_server_addr() IS DISTINCT FROM inet '127.0.0.1'"))
  }
  const sql=drafts.hardening
  assert.ok(sql.endsWith(src.v7b.split('BEGIN;\n')[1]))
  const drop=sql.indexOf('DROP CONSTRAINT employee_type_overrides_type_code_fkey')
  for(const key of ['override_employee_company_fk','override_setting_company_fk']){
    const at=sql.indexOf('ADD CONSTRAINT '+key)
    assert.ok(at>0 && at<drop)
  }
  assert.ok(drop<sql.indexOf('DROP CONSTRAINT IF EXISTS attendance_settings_code_key'))
  assert.doesNotMatch(sql,/DROP CONSTRAINT[^;]*CASCADE/i)
  assert.match(drafts.trigger,/FROM public\.employees WHERE id = NEW\.employee_id/)
  assert.doesNotMatch(drafts.trigger,/FROM employees\b|pg_catalog, public/)
})

test('Register keeps payroll protection and requires a per-employee approval guard',()=>{
  const {register,request}=candidateInputs()
  for(const draft of [register,request]){
    assert.match(draft,/LOCK TABLE public\.monthly_salary IN SHARE MODE/)
    assert.match(draft,/LOCK TABLE public\.attendance_requests IN ROW EXCLUSIVE MODE/)
    assert.match(draft,/transaction_isolation'\) <> 'read committed'/)
  }
  assert.match(register,/BEFORE INSERT OR UPDATE OR DELETE ON public\.attendance_requests/)
  assert.match(register,/tgtype=31/)
  assert.match(register,/ORDER BY e\.id FOR UPDATE/)
  assert.match(register,/Request lock prerequisite unavailable/)
  assert.ok(request.includes("AND role IN ('"+reviewRoles.join("','")+"') FOR SHARE;"))
})

test('A SQL failure on the candidate path must propagate without an automatic repair',async()=>{
  let observerCalled=false
  const problem=Object.assign(new Error('employees'),{code:'42P01',where:'enforce_child_employee_same_company'})
  await assert.rejects(probeTrigger({writer:{query:async()=>{throw problem}},
    observer:{query:async()=>{observerCalled=true}},candidate:{},pass:assert.fail}),e=>e===problem)
  assert.equal(observerCalled,false)
})

test('Role comparison rejects unexpected access and lost access',()=>{
  const resolve=({role,company_role,is_super_admin})=>role==='super_admin'||is_super_admin?'super_admin':company_role
  const allowed=role=>['owner','admin','manager','super_admin'].includes(role)
  comparePolicy(resolve,allowed)
  assert.throws(()=>comparePolicy(resolve,()=>true),/mismatch/)
  assert.throws(()=>comparePolicy(resolve,role=>allowed(role)&&role!=='manager'),/mismatch/)
})

test('Candidate mode rejects a supplied target before checking binaries or opening a database',()=>{
  const file=fileURLToPath(new URL('run-isolated-audit.mjs',import.meta.url))
  const r=spawnSync(process.execPath,[file,'--candidate'],{encoding:'utf8',timeout:8000,
    env:{...process.env,PHASE2B_DATABASE_URL:'postgresql://invalid.invalid/phase2b_disposable'}})
  assert.equal(r.status,1)
  assert.match(r.stderr,/Refusing supplied/)
  assert.doesNotMatch(r.stderr,/invalid\.invalid/)
})
