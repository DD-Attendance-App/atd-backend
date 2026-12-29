import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { backendRoot } from './paths.mjs'
import { candidateInputs } from './candidate-inputs.mjs'
import { A, B, e1, eB, e2 } from './cases.mjs'

export function forwardInputs(root=backendRoot) {
  const load=(file,digest)=>{
    const text=readFileSync(join(root,'docs/phase2b/after-v7b',file),'utf8').replace(/\r\n/g,'\n')
    if(createHash('sha256').update(text).digest('hex')!==digest) throw new Error('Post-v7b input changed: '+file)
    return text
  }
  const {trigger,register,request}=candidateInputs(root)
  return {
    trigger,register,request,
    forward:load('overrides.local.sql','f6f24264a69714a5fc9fed4eec3659033d061ed8d1170488807f7249b27e14a3'),
    checks:load('Read-only-check.txt','dda850beab43a4f8d1e325d6e30882743cfa20986ef4b0d68e67071240b44a40')
  }
}

// Construct an empty, synthetic prehistory without a type-code reference.
// This changes only the input buffer used to build the disposable database.
export function noLegacyReference(v1) {
  const pattern=/(type_code[ \t]+TEXT NOT NULL) REFERENCES attendance_settings\(code\) ON DELETE CASCADE,/g
  assert.equal(v1.match(pattern)?.length,1,'Unexpected v1 code reference')
  return v1.replace(pattern,'$1,')
}

async function snapshot(db) {
  const q=await db.query(`SELECT
    (SELECT jsonb_agg(to_jsonb(t) ORDER BY t.version) FROM public.atd_schema_version t) AS versions,
    (SELECT jsonb_agg(to_jsonb(o)-'company_id' ORDER BY o.id) FROM public.employee_type_overrides o) AS overrides,
    EXISTS (SELECT FROM pg_attribute WHERE attrelid='public.employee_type_overrides'::regclass
             AND attname='company_id' AND NOT attisdropped) AS scoped,
    (SELECT count(*)::int FROM pg_constraint WHERE conrelid='public.employee_type_overrides'::regclass
             AND contype='f' AND confrelid='public.attendance_settings'::regclass) AS code_links`)
  return q.rows[0]
}

export async function runForward(db,files,candidate,pass,abortExpected) {
  assert.ok(candidate.forward && !candidate.hardening)
  // Build the already-migrated starting point once in the new empty cluster.
  await db.query(files.v7b)
  await db.query(files.tenants)
  await db.query(`INSERT INTO public.employee_type_overrides(employee_id,type_code,override_amount,override_multiplier)
    VALUES ($1,'P',0,0),($2,'P',22.50,1.25)`,[e1,eB])
  const compat=candidate.compat ? await import('./compatibility.mjs') : null
  if (compat) {
    await compat.hostedAttendanceShape(db)
    await compat.fixture(db)
  }
  const layout=compat ? await compat.snapshotLayout(db) : null
  const before=await snapshot(db)
  assert.deepEqual(before.versions.map(row=>row.version),['v7','v7b'])
  assert.equal(before.overrides.length,3)
  assert.equal(before.code_links,0)
  assert.equal(before.scoped,false)
  pass('Synthetic post-v7b starting point with existing overrides and no legacy code FK')
  const read=async()=>{
    const rows=(await db.query(candidate.checks)).rows
    assert.equal(rows.length,8)
    return rows
  }
  const baseline=await read()
  assert.match(baseline[0].result,/^No unmatched/)
  assert.equal(JSON.parse(baseline[1].result).overrides,3)
  assert.equal(JSON.parse(baseline[3].result).override_keys_not_null,true)
  pass('Read-only report returns eight rows on the synthetic baseline')
  const sql=candidate.forward
  assert.equal(sql.match(/^COMMIT;$/gm)?.length,1)
  assert.equal(sql.match(/^DO \$pre\$$/gm)?.length,1)
  // Inject an A override for a code that only B owns. Use a rolled-back
  // transaction for the data check, then the same fault in the DDL test.
  const mismatch=`INSERT INTO public.attendance_settings(company_id,code,label)
    VALUES ('${B}','B_ONLY','Synthetic B');
    INSERT INTO public.employee_type_overrides(employee_id,type_code,override_amount)
    VALUES ('${e2}','B_ONLY',99);`
  await db.query('BEGIN')
  try {
    await db.query(mismatch)
    const invalid=await read()
    assert.match(invalid[0].result,/^Stop/)
    assert.equal(JSON.parse(invalid[1].result).missing_same_company_code,1)
  } finally { await db.query('ROLLBACK') }
  const broken=sql.replace(/^DO \$pre\$$/m,()=>mismatch+'\nDO $pre$')
  await abortExpected(db,broken,'P7602',e=>e.message==='Unmatched employee or company code')
  assert.deepEqual(await snapshot(db),before)
  pass('A code found only in another company blocks backfill, leaving original rows intact')
  await abortExpected(db,sql.replace(/^COMMIT;$/m,()=> 'SELECT 1/0;\nCOMMIT;'),'22012',()=>true)
  assert.deepEqual(await snapshot(db),before)
  if (compat) assert.deepEqual(await compat.snapshotLayout(db),layout)
  pass('Failure after DDL restores the exact starting data and migration registry')
  await db.query(sql)
  if (compat) await compat.checkLayout(db,layout,pass)
  const after=await snapshot(db)
  assert.deepEqual(after,{...before,scoped:true,code_links:1})
  const joined=(await db.query(`SELECT count(*)::int AS matches FROM public.employee_type_overrides o
    JOIN public.employees e ON e.id=o.employee_id AND e.company_id=o.company_id
    JOIN public.attendance_settings s ON s.company_id=o.company_id AND s.code=o.type_code`)).rows[0]
  assert.equal(joined.matches,3)
  await abortExpected(db,sql,'P7601',e=>e.message==='Unexpected override baseline')
  assert.deepEqual(await snapshot(db),after)
  pass('Post-v7b transition preserves fields, legitimate zeroes and v7/v7b markers, then rejects replay')
  const invalidFK=(statement,values,name)=>assert.rejects(db.query(statement,values),
    err=>err.code==='23503' && err.constraint===name)
  await invalidFK(`UPDATE public.employee_type_overrides SET employee_id=$1
    WHERE employee_id=$2 AND type_code='P'`,[eB,e1],'override_employee_company_fk')
  await invalidFK(`INSERT INTO public.employee_type_overrides(company_id,employee_id,type_code)
    VALUES ($1,$2,'H')`,[B,e1],'override_employee_company_fk')
  await invalidFK(`INSERT INTO public.employee_type_overrides(employee_id,type_code)
    VALUES ($1,'BAD_CODE')`,[e1],'override_setting_company_fk')
  await invalidFK("UPDATE public.attendance_settings SET code='P2' WHERE company_id=$1 AND code='P'",[A],'override_setting_company_fk')
  await invalidFK("DELETE FROM public.attendance_settings WHERE company_id=$1 AND code='P'",[B],'override_setting_company_fk')
  assert.deepEqual(await snapshot(db),after)
  pass('Cross-company reassignment, invalid codes, and removal or rename of referenced settings are blocked')
  // Match only the synthetic app's override access here. No grant is in the DDL.
  await db.query('GRANT SELECT,INSERT,UPDATE,DELETE ON public.employee_type_overrides TO service_role')
}

export async function testOverrideWriter({writer,observer,pass}) {
  const upsert=async(emp,amount)=>(await writer.query(`INSERT INTO public.employee_type_overrides
    (employee_id,type_code,override_amount) VALUES ($1,'OT',$2)
    ON CONFLICT(employee_id,type_code) DO UPDATE SET override_amount=excluded.override_amount
    RETURNING company_id, override_amount::int AS amount`,[emp,amount])).rows[0]
  assert.deepEqual(await upsert(e1,111),{company_id:A,amount:111})
  assert.deepEqual(await upsert(eB,222),{company_id:B,amount:222})
  assert.deepEqual(await upsert(e1,0),{company_id:A,amount:0})
  const result=await observer.query(`SELECT company_id, override_amount::int AS amount
    FROM public.employee_type_overrides WHERE employee_id IN ($1,$2) AND type_code='OT'
    ORDER BY company_id`,[e1,eB])
  assert.deepEqual(result.rows,[{company_id:A,amount:0},{company_id:B,amount:222}])
  pass('Service-role upserts without company_id derive the employee company, including a zero update')
}

export async function testPayrollLock({writer,rival,observer,pass}) {
  // Cover the outstanding global SHARE lock. Measure the conflict while
  // holding A open, then require a B write to succeed after A releases.
  const { save,set,w1 }=await import('./cases.mjs')
  const day='2027-02-02'
  const sql='UPDATE public.monthly_salary SET is_finalized=is_finalized WHERE employee_id=$1 AND year=2027 AND month=2'
  await observer.query('INSERT INTO public.monthly_salary(employee_id,year,month) VALUES ($1,2027,2)',[eB])
  await writer.query('BEGIN')
  try {
    await save(writer,day,[set(e1,w1)])
    await rival.query('BEGIN')
    try {
      await rival.query("SET LOCAL lock_timeout='500ms'")
      await assert.rejects(rival.query(sql,[eB]),e=>e.code==='55P03')
    } finally { await rival.query('ROLLBACK') }
  } finally { await writer.query('ROLLBACK') }
  assert.equal((await rival.query(sql,[eB])).rowCount,1)
  pass('Payroll contention reproduced across companies and the waiting operation succeeds after release')
  console.warn('REVIEW: a register transaction still delays unrelated payroll writes. This is a measured limitation.')
}
