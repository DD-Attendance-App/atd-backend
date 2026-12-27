// Disposable cluster only. All input buffers are checked before the cluster starts.
import assert from 'node:assert/strict'
import { noLegacyReference, runForward } from './post-v7b.mjs'
import { A, B, e1, eB, w1, set, save } from './cases.mjs'

export function bridge(v7b, extra, forceFailure = false) {
  const begin = /^BEGIN;[ \t]*$/gm
  const commit = /^COMMIT;[ \t]*$/gm
  assert.equal(v7b.match(begin)?.length,1)
  assert.equal(v7b.match(commit)?.length,1)
  assert.ok(v7b.trimEnd().endsWith('COMMIT;'))
  // Use callbacks so that PL/pgSQL dollar quotes are preserved literally.
  return v7b.replace(begin, () => 'BEGIN;\n'+extra+'\n')
    .replace(commit, () => (forceFailure ? 'SELECT 1/0;\n' : '')+'COMMIT;')
}
async function abortExpected(db, sql, code, details) {
  let err
  try { await db.query(sql) } catch (e) { err = e }
  if (!err) throw new Error('Expected migration abort '+code+' did not occur')
  let state
  try { await db.query('SELECT 1') } catch (e) { state=e.code }
  await db.query('ROLLBACK')
  if (err.code !== code || !details(err)) throw err
  assert.equal(state,'25P02','Statement was not inside the expected failed transaction')
  assert.equal((await db.query('SELECT 1 AS ok')).rows[0].ok,1)
}
async function legacyState(c) {
  const q = await c.query(`SELECT
    EXISTS(SELECT FROM pg_constraint WHERE conrelid='public.employee_type_overrides'::regclass
           AND confrelid='public.attendance_settings'::regclass AND conname='employee_type_overrides_type_code_fkey') AS old_fk,
    EXISTS(SELECT FROM atd_schema_version WHERE version='v7b') AS hardened,
    EXISTS(SELECT FROM pg_attribute WHERE attrelid='public.employee_type_overrides'::regclass
           AND attname='company_id' AND NOT attisdropped) AS scoped,
    (SELECT jsonb_agg(to_jsonb(o) - 'company_id' ORDER BY o.id) FROM employee_type_overrides o) AS overrides`)
  return q.rows[0]
}
export async function migrate(db, files, pass, candidate) {
  const apply = name => db.query(files[name])
  await apply('auth')
  if (candidate?.forward) await db.query(noLegacyReference(files.v1))
  else await apply('v1')
  for (const name of ['v4','v5','v6']) await apply(name)
  await apply('legacy')
  await abortExpected(db,files.v7,'P0001',e=>e.message.includes('P1-C02: atd_migration_control missing'))
  pass('v7 abort, 25P02, rollback and reuse on one connection')
  await apply('control')
  await apply('v7')
  if (candidate?.forward) await runForward(db,files,candidate,pass,abortExpected)
  else await legacyTransition(db,files,pass,candidate,apply)
  if (candidate?.compat) {
    // The guarded forward transaction already installed the trigger and both RPCs.
    assert.equal(candidate.trigger,undefined)
  } else if (candidate) {
    await db.query(candidate.trigger)
    await db.query(candidate.register)
    await db.query(candidate.request)
    pass('Exact candidate files 02, 03 and 04 installed')
  } else {
    await apply('register')
    await apply('request')
  }
  const perms = (await db.query(`SELECT p.proname,
    has_function_privilege('service_role',p.oid,'EXECUTE') AS service,
    has_function_privilege('anon',p.oid,'EXECUTE') OR has_function_privilege('authenticated',p.oid,'EXECUTE') AS direct
    FROM pg_proc p WHERE pronamespace='public'::regnamespace
    AND proname IN ('save_attendance_day_v1','review_attendance_request_v1')`)).rows
  assert.equal(perms.length,2)
  assert.ok(perms.every(r=>r.service && !r.direct))
  pass('Both RPCs grant service execution and deny direct client roles')
  // Simulate hosted service table grants only on the disposable instance.
  await db.query(`GRANT SELECT,UPDATE ON public.companies,public.company_members,public.warehouses,
    public.warehouse_members,public.user_profiles,public.employees,public.attendance_settings,
    public.attendance_records,public.attendance_requests,public.monthly_salary TO service_role`)
  await db.query('GRANT INSERT,DELETE ON public.attendance_records TO service_role')
  // Only the disposable fixture grants INSERT to simulate the payroll writer.
  if (candidate?.compat) await db.query('GRANT INSERT ON public.monthly_salary TO service_role')
}

async function legacyTransition(db,files,pass,candidate,apply) {
  const before = await legacyState(db)
  assert.ok(before.old_fk && !before.hardened && !before.scoped)
  assert.equal(before.overrides.length,1)
  assert.equal(before.overrides[0].override_amount,321)
  await abortExpected(db,files.v7b,'2BP01',e=>{
    const msg = [e.message,e.detail].join(' ')
    return msg.includes('attendance_settings_code_key') && msg.includes('employee_type_overrides')
  })
  assert.deepEqual(await legacyState(db),before)
  pass('Unmodified backend v7b failed at the expected v1 FK only')
  const sql = candidate ? candidate.hardening : bridge(files.v7b,files.bridge)
  assert.equal(sql.match(/^COMMIT;$/gm)?.length,1)
  assert.ok(sql.trimEnd().endsWith('COMMIT;'))
  const withFault = sql.replace(/^COMMIT;$/m, ()=>'SELECT 1/0;\nCOMMIT;')
  await abortExpected(db,withFault,'22012',()=>true)
  assert.deepEqual(await legacyState(db),before)
  pass('Forced failure before commit restored v1 FK, values and schema version')
  await db.query(sql)
  const after = await legacyState(db)
  assert.ok(!after.old_fk && after.hardened && after.scoped)
  assert.deepEqual(after.overrides,before.overrides)
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM employee_type_overrides o
    JOIN employees e ON e.id=o.employee_id AND e.company_id=o.company_id
    JOIN attendance_settings s ON s.company_id=o.company_id AND s.code=o.type_code`)).rows[0].n,1)
  pass((candidate ? 'Candidate 01' : 'Test-only')+' composite FK transition preserved every original override field')
  await apply('tenants')
  await db.query(`INSERT INTO employee_type_overrides(employee_id,type_code,override_amount)
    VALUES ($1,'OT',111),($2,'OT',222)`,[e1,eB])
  const check = async () => (await db.query(`SELECT company_id,override_amount::int AS amount
    FROM employee_type_overrides WHERE employee_id IN ($1,$2) ORDER BY company_id`,[e1,eB])).rows
  const pair = [{company_id:A,amount:111},{company_id:B,amount:222}]
  assert.deepEqual(await check(),pair)
  for (const [company,code,fk] of [[B,'P','override_employee_company_fk'],[A,'NO_SUCH_TYPE','override_setting_company_fk']]) {
    await assert.rejects(db.query(`INSERT INTO employee_type_overrides(company_id,employee_id,type_code)
      VALUES ($1,$2,$3)`,[company,e1,code]),e=>e.code==='23503' && e.constraint===fk)
  }
  await assert.rejects(db.query("UPDATE attendance_settings SET code='OT_OLD' WHERE company_id=$1 AND code='OT'",[A]),
    e=>e.code==='23503' && e.constraint==='override_setting_company_fk')
  await db.query('BEGIN')
  try {
    await db.query("DELETE FROM attendance_settings WHERE company_id=$1 AND code='OT'",[B])
    assert.deepEqual(await check(),[pair[0]])
  } finally {
    await db.query('ROLLBACK')
  }
  assert.deepEqual(await check(),pair)
  pass('Two company rates, mismatches, parent rename and original company-scoped delete cascade')
}

export async function probeTrigger({writer,observer,pass,candidate}) {
  if (candidate) {
    // No fallback, no search_path change. Both the insert and a separate
    // connection's read must work through the exact candidate trigger.
    const day='2026-05-01'
    const [saved]=await save(writer,day,[set(e1,w1)])
    assert.ok(saved.revision)
    const read=await observer.query('SELECT revision FROM public.attendance_records WHERE employee_id=$1 AND date=$2 AND company_id=$3',[e1,day,A])
    assert.equal(read.rows[0]?.revision,saved.revision)
    await assert.rejects(observer.query(`INSERT INTO public.attendance_records
      (employee_id,company_id,date,month,year,status) VALUES ($1,$2,'2026-05-02',5,2026,'P')`,[e1,B]),
      e=>e.code==='P0001' && /child.company_id/.test(e.message))
    pass('Qualified trigger worked without fallback and rejected a mismatched company')
    return
  }
  // The 1C/1D functions set search_path=pg_catalog. The v7 child trigger
  // reads an unqualified employees relation. Isolate and label any workaround.
  const attempt = () => save(writer,'2026-05-01',[set(e1,w1)])
  let error
  await writer.query('BEGIN')
  try { await attempt() } catch (e) { error = e }
  finally { await writer.query('ROLLBACK') }
  if (!error) { pass('Original trigger resolves the employee table'); return }
  if (error.code!=='42P01' || !/employees/.test(error.message) || !/enforce_child_employee_same_company/.test(error.where||'')) throw error
  console.warn('BLOCKER: original v7 child trigger cannot resolve employees (42P01). Testing a LOCAL candidate only.')
  await observer.query('ALTER FUNCTION public.enforce_child_employee_same_company() SET search_path = pg_catalog, public, pg_temp')
  const [r] = await attempt()
  assert.ok(r.revision)
  pass('Test-only trigger path candidate retested')
}
