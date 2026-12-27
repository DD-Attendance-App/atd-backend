// Offline harness checks. These do not create a server or simulate SQL success.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { readInputs } from './lib/inputs.mjs'
import { bridge } from './lib/verify-migrations.mjs'
import { verifyConnection } from './run-isolated-audit.mjs'
import { A,B,e1,e2,eB,w1,w2,wB,reviewer } from './lib/cases.mjs'
import { connectPg } from './lib/pg-guard.mjs'

test('SQL pins and fixture IDs', () => {
  const files=readInputs()
  const ids=[A,B,e1,e2,eB,w1,w2,wB,reviewer]
  assert.equal(new Set(ids).size,ids.length)
  for (const id of ids) {
    assert.match(id,/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/)
    if (id!==reviewer) assert.ok(files.tenants.includes(id))
  }
  assert.match(files.tenants,/monthly_salary/)
  assert.match(files.v1,/monthly_salary\s+NUMERIC/)
})
test('bridge keeps exactly one outer transaction and both FK checks precede the drop',()=>{
  const files=readInputs()
  for(const inject of [false,true]){
    const sql=bridge(files.v7b,files.bridge,inject)
    assert.equal(sql.match(/^BEGIN;$/gm).length,1)
    assert.equal(sql.match(/^COMMIT;$/gm).length,1)
    assert.ok(sql.trimEnd().endsWith('COMMIT;'))
    assert.equal(sql.includes('SELECT 1/0;'),inject)
    assert.ok(sql.includes(files.bridge))
    assert.ok(sql.indexOf('override_setting_company_fk')<sql.indexOf('DROP CONSTRAINT employee_type_overrides_type_code_fkey'))
    for(const table of ['warehouses','employees','attendance_settings','leave_bonus_rules']){
      const name=table+(table==='employees'?'_emp_code_key':'_code_key')
      const remove=sql.indexOf('DROP CONSTRAINT IF EXISTS '+name)
      assert.ok(remove!==-1 && remove<sql.indexOf('DROP INDEX IF EXISTS '+name))
    }
  }
  assert.throws(()=>bridge(files.v7b+'COMMIT;\n',files.bridge))
})
test('unverified clients cannot create a database',async()=>{
  const here=fileURLToPath(new URL('.',import.meta.url))
  const cluster={user:'test',port:57000,data:here,systemId:'98765',checkPid:()=>{}}
  const row={username:'test',port:57000,ip:'127.0.0.1',addr:'127.0.0.1',db:'postgres',dir:here,major:17,sys:'98765'}
  const conn=diff=>({query:async sql=>{
    assert.match(sql,/^SELECT /)
    return {rows:[{...row,...diff}]}
  }})
  await verifyConnection(conn({}),cluster,'postgres')
  for(const bad of [{username:'other'},{port:5432},{ip:'::1'},{ip:null},{addr:'*'},
    {db:'other'},{dir:fileURLToPath(new URL('../',import.meta.url))},{major:16},{sys:'98766'}]) {
    await assert.rejects(verifyConnection(conn(bad),cluster,'postgres'),/mismatch/)
  }
})
test('old URL modes always fail, even with a disposable-looking name',async()=>{
  await assert.rejects(connectPg(),/disabled/)
  const file=fileURLToPath(new URL('run-isolated-audit.mjs',import.meta.url))
  const r=spawnSync(process.execPath,[file,'--check'],{encoding:'utf8',timeout:8000,
    env:{...process.env,PHASE2B_DATABASE_URL:'postgresql://invalid.invalid/phase2b_disposable'}})
  assert.equal(r.status,1)
  assert.match(r.stderr,/Refusing supplied/)
  assert.doesNotMatch(r.stderr,/invalid\.invalid/)
})
