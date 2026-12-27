import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { readInputs } from './lib/inputs.mjs'
import { forwardInputs, noLegacyReference } from './lib/post-v7b.mjs'
import { candidateInputs } from './lib/candidate-inputs.mjs'

test('The synthetic baseline changes only the single legacy code reference',()=>{
  const old=readInputs().v1
  const revised=noLegacyReference(old)
  assert.equal(revised,old.replace(' REFERENCES attendance_settings(code) ON DELETE CASCADE,',','))
  assert.match(revised,/REFERENCES employees\(id\) ON DELETE CASCADE/)
  assert.throws(()=>noLegacyReference(revised))
  assert.throws(()=>noLegacyReference(old+old))
})
test('New mode selects a forward change and the exact previously verified RPC drafts',()=>{
  const next=forwardInputs(), prior=candidateInputs()
  for(const name of ['trigger','register','request']) assert.equal(next[name],prior[name])
  assert.equal(next.hardening,undefined)
  const sql=next.forward
  assert.equal(sql.match(/^BEGIN;$/gm)?.length,1)
  assert.equal(sql.match(/^COMMIT;$/gm)?.length,1)
  assert.equal(sql.match(/^DO \$pre\$$/gm)?.length,1)
  assert.match(sql,/Requires the disposable Attivro runner/)
  assert.match(sql,/version='v7b'/)
  assert.doesNotMatch(sql,/\b(DROP|TRUNCATE|CASCADE)\b|INSERT INTO|DELETE FROM|UPDATE public\.atd_schema_version/i)
  assert.ok(sql.includes('s.company_id=e.company_id AND s.code=o.type_code'))
  assert.ok(sql.indexOf('P7602')<sql.indexOf('ADD COLUMN company_id'))
  assert.match(sql,/REFERENCES public\.attendance_settings\(company_id,code\) ON DELETE RESTRICT/)
  assert.match(sql,/REFERENCES public\.employees\(company_id,id\) ON DELETE NO ACTION/)
})
test('The shareable check is one aggregate query with a fixed table list',()=>{
  const sql=forwardInputs().checks.replace(/--[^\n]*/g,'').trim()
  assert.equal(sql.split(';').length,2)
  assert.ok(sql.startsWith('WITH')&&sql.endsWith('SELECT check_name,result FROM d ORDER BY check_name;'))
  const plain=sql.replace(/'[^']*'/g,"''")
  assert.doesNotMatch(plain,/\b(update|insert|delete|drop|create|alter|grant|revoke|truncate|copy|call|do|into|execute|set|lock|merge|notify|refresh|set_config|nextval|query_to_xml)\b/i)
  assert.doesNotMatch(plain,/login_pin|password|\bemail\b|phone|override_amount|\breturning\b/i)
  assert.equal((plain.match(/UNION ALL SELECT/g)||[]).length,7)
  const tables=[...plain.matchAll(/(?:FROM|JOIN) public\.(\w+)/g)].map(m=>m[1])
  assert.deepEqual([...new Set(tables)].sort(),['attendance_settings','employee_type_overrides','employees'])
  assert.equal((plain.match(/row_security_active/g)||[]).length,3)
})
test('Forward rehearsal refuses any provided target',()=>{
  const file=fileURLToPath(new URL('run-isolated-audit.mjs',import.meta.url))
  const r=spawnSync(process.execPath,[file,'--after-v7b'],{encoding:'utf8',timeout:8000,
    env:{...process.env,PHASE2B_DATABASE_URL:'postgresql://invalid.invalid/phase2b_disposable'}})
  assert.equal(r.status,1)
  assert.match(r.stderr,/Refusing supplied/)
  assert.doesNotMatch(r.stderr,/invalid\.invalid/)
})
