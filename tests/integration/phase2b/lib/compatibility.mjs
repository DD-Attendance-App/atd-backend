import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { backendRoot } from './paths.mjs'
import { forwardInputs } from './post-v7b.mjs'
import { e1,e2,eB,w1,w2,reviewer,save,set,mark,clear,rejects,contested } from './cases.mjs'
import { issue,preview,review,state } from '../review-attendance-request-v1.scenarios.mjs'

export function compatibilityInputs(root=backendRoot) {
  const {checks}=forwardInputs(root)
  const forward=readFileSync(join(root,'docs/phase2b/compat/attivro.compat.review.sql'),'utf8').replace(/\r\n/g,'\n')
  const pin='afb861806bcc1fd78addc1ff4635fd9b2044225be4d1d11c117688c7eebb2fcd'
  if(createHash('sha256').update(forward).digest('hex')!==pin) throw new Error('Compatibility SQL changed')
  return {compat:true,forward,checks}
}

// Post-v7b compatibility tests start before v8, so they cannot run v8b.
// This hosted-equivalent shape is a documented substitute for that path only.
export async function hostedAttendanceShape(db) {
  await db.query(`ALTER TABLE public.attendance_records
      ADD COLUMN IF NOT EXISTS marked_by uuid REFERENCES public.user_profiles(id),
      ALTER COLUMN ot_hours SET DEFAULT 0`)
}

// Seed attendance rows after the documented v8b shape bridge.
// Fresh-install verification must apply v8b; this helper does not alter schema.
export async function fixture(db) {
  const shape = await db.query(`
    SELECT count(*)::int AS n
    FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'attendance_records'
      AND column_name IN ('ot_hours', 'notes', 'marked_by')
  `)
  if (shape.rows[0].n !== 3) {
    throw new Error('attendance_records is missing the documented v8b shape; apply v8b-attendance-record-shape.sql before v9')
  }
  await db.query(`INSERT INTO public.attendance_records
    (employee_id,date,month,year,status,marked_by,notes,ot_hours)
    VALUES ($1,'2027-01-01',1,2027,'P','aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa','keep this note',1.25),
           ($1,'2027-01-02',1,2027,'P',NULL,NULL,DEFAULT)`,[e1])
}

export async function snapshotLayout(db) {
  return (await db.query(`SELECT
    (SELECT jsonb_agg(to_jsonb(a)-'revision' ORDER BY a.date) FROM public.attendance_records a) AS original,
    EXISTS(SELECT FROM pg_attribute WHERE attrelid='public.attendance_records'::regclass
              AND attname='revision' AND NOT attisdropped) AS revision,
    (SELECT count(*)::int FROM pg_proc WHERE pronamespace='public'::regnamespace AND proname IN
      ('save_attendance_day_v1','review_attendance_request_v1','lock_salary_employee_v1',
       'rotate_attendance_revision_v1','lock_approved_employee_v1','fill_override_company_v1')) AS functions,
    (SELECT prosrc FROM pg_proc WHERE oid='public.enforce_child_employee_same_company()'::regprocedure) AS child`)).rows[0]
}

export async function checkLayout(db,before,pass) {
  const after=await snapshotLayout(db)
  assert.equal(before.original.length,2)
  assert.equal(before.original[1].ot_hours,0)
  assert.equal(before.revision,false)
  assert.equal(before.functions,0)
  assert.deepEqual(after.original,before.original)
  assert.equal(after.revision,true)
  assert.equal(after.functions,6)
  assert.notEqual(after.child,before.child)
  assert.match(after.child,/FROM public\.employees /)
  assert.equal((await db.query('SELECT count(DISTINCT revision)::int AS n FROM public.attendance_records')).rows[0].n,2)
  pass('One transaction installs the new functions, preserves existing marks and assigns distinct revisions')
}

export async function testClears({writer,observer,pass}) {
  const read=day=>mark(observer,e1,day)
  const add=day=>save(writer,day,[set(e1,w1)])
  const remove=(day,prior)=>save(writer,day,[clear(prior.revision)])
  const seed='2027-01-02'
  const seeded=await read(seed)
  assert.equal(seeded.ot_hours,0)
  await remove(seed,seeded)
  assert.equal(await read(seed),null)
  for(const [day,hours] of [['2027-01-03',0],['2027-01-04',null]]){
    await add(day)
    if(hours===null) await observer.query('UPDATE public.attendance_records SET ot_hours=NULL WHERE employee_id=$1 AND date=$2',[e1,day])
    const prior=await read(day)
    assert.equal(prior.ot_hours,hours)
    assert.equal(prior.marked_by,null)
    assert.equal(prior.notes,null)
    await remove(day,prior)
    assert.equal(await read(day),null)
    await rejects(remove(day,prior),'PT409','stale')
  }
  pass('Existing and new default-zero marks and NULL overtime marks clear once and stay cleared')

  // Isolate each metadata condition. No other column can mask a missing guard.
  for (const [day,field,value] of [
    ['2027-01-05','marked_by',reviewer],['2027-01-06','notes','retained'],
    ['2027-01-07','ot_hours',1.25],['2027-01-08','ot_hours',-0.5],
  ]){
    await add(day)
    const old=await read(day)
    await observer.query('UPDATE public.attendance_records SET '+field+'=$3 WHERE employee_id=$1 AND date=$2',[e1,day,value])
    const fresh=await read(day)
    assert.equal(fresh[field],value)
    assert.notEqual(fresh.revision,old.revision)
    await rejects(remove(day,old),'PT409','stale')
    await rejects(save(writer,day,[set(e2,w2),clear(fresh.revision)]),'PT409','metadata')
    assert.deepEqual(await read(day),fresh)
    assert.equal(await mark(observer,e2,day),null)
  }
  pass('Attribution, notes and each nonzero overtime value independently protect clears and the rest of a batch')
  const credited=await read('2027-01-05')
  await save(writer,'2027-01-05',[set(e1,w1,'H',credited.revision)])
  const changed=await read('2027-01-05')
  assert.equal(changed.marked_by,reviewer)
  assert.equal(changed.status,'H')
  const p=await preview(observer,await issue(observer,'2027-01-05'))
  await review(writer,p)
  assert.equal((await read('2027-01-05')).marked_by,reviewer)
  assert.equal((await read('2027-01-05')).status,'L')
  pass('Manual edits and approvals preserve existing marked_by attribution')

  await observer.query('ALTER TABLE public.attendance_records ADD COLUMN synthetic_meta text')
  try {
    const date='2027-01-09'
    await add(date)
    await observer.query("UPDATE public.attendance_records SET synthetic_meta='keep' WHERE employee_id=$1 AND date=$2",[e1,date])
    const row=await read(date)
    await rejects(remove(date,row),'PT409','metadata')
    assert.deepEqual(await read(date),row)
  } finally {
    await observer.query('ALTER TABLE public.attendance_records DROP COLUMN synthetic_meta')
  }
  pass('Future non-null metadata remains protected')
}

export async function testSalaryCoordination(ctx) {
  const {writer,rival,observer,pass}=ctx
  const request=async day=>preview(observer,await issue(observer,day))
  const register=(c,day,id=e1,site=w1)=>save(c,day,[set(id,site)])
  const create=(id,m)=>observer.query('INSERT INTO public.monthly_salary(employee_id,year,month) VALUES($1,2027,$2)',[id,m])
  const finalize=(c,id,m)=>c.query('UPDATE public.monthly_salary SET is_finalized=true WHERE employee_id=$1 AND year=2027 AND month=$2 RETURNING is_finalized',[id,m])
  const insertFinal=(c,id,m)=>c.query('INSERT INTO public.monthly_salary(employee_id,year,month,is_finalized) VALUES($1,2027,$2,true)',[id,m])
  const finalized=async(id,m)=>(await observer.query('SELECT is_finalized FROM public.monthly_salary WHERE employee_id=$1 AND year=2027 AND month=$2',[id,m])).rows[0]?.is_finalized
  async function held(first,second){
    await writer.query('BEGIN')
    try {
      await first()
      await second()
      await writer.query('COMMIT')
    } catch(e) {
      await writer.query('ROLLBACK')
      throw e
    }
  }
  const busy='Employee busy. Reload and recalculate payroll.'
  const approval=await request('2027-03-02')
  await rival.query("SET lock_timeout='2s'")
  try {
    for (const [m,operation] of [[2,()=>register(writer,'2027-02-02')],[3,()=>review(writer,approval)]]){
      await create(eB,m)
      await create(e1,m)
      await held(operation,async()=>{
        assert.equal((await finalize(rival,eB,m)).rowCount,1)
        assert.equal(await finalized(eB,m),true)
        await rejects(finalize(rival,e1,m),'PT409',busy)
        assert.equal(await finalized(e1,m),false)
      })
    }
    pass('Register and approval each allow unrelated payroll to commit and reject a same-employee finalization')
    const other=await request('2027-04-03')
    await held(()=>insertFinal(writer,eB,4),async()=>{
      await register(rival,'2027-04-02')
      await review(rival,other)
      assert.equal((await mark(observer,e1,'2027-04-02')).status,'P')
      assert.equal((await mark(observer,e1,'2027-04-03')).status,'L')
      assert.equal(await finalized(eB,4),undefined)
    })
    assert.equal(await finalized(eB,4),true)
    pass('With company B payroll open, company A attendance and approval both commit first')
    await create(e2,5)
    await held(()=>register(writer,'2027-05-02'),async()=>{
      await rejects(insertFinal(rival,e1,5),'PT409',busy)
      assert.equal(await finalized(e1,5),undefined)
      assert.equal((await finalize(rival,e2,5)).rowCount,1)
      assert.equal(await finalized(e2,5),true)
    })
    pass('First salary insert is guarded while another employee in the same company proceeds')
  } finally { await rival.query('RESET lock_timeout') }
  await contested(ctx,()=>insertFinal(writer,e1,6),()=>register(rival,'2027-06-07'),'protected')
  assert.equal(await mark(observer,e1,'2027-06-07'),null)
  assert.equal(await finalized(e1,6),true)
  const july=await request('2027-07-03')
  await create(e1,7)
  await contested(ctx,()=>finalize(writer,e1,7),()=>review(rival,july),'Finalized payroll')
  assert.equal((await state(observer,july.id)).req.status,'pending')
  assert.equal(await mark(observer,e1,july.date_from),null)
  assert.equal(await finalized(e1,7),true)
  pass('Attendance waits for a pending salary insert or update and honors the committed finalization')

  const aug=await request('2027-08-03')
  const prior=await state(observer,aug.id)
  await observer.query('ALTER TABLE public.monthly_salary DISABLE TRIGGER lock_salary_employee_v1')
  try {
    await rejects(register(writer,'2027-08-02'),'PT503','Payroll lock prerequisite unavailable')
    await rejects(review(writer,aug),'PT503','Payroll lock prerequisite unavailable')
    assert.equal(await mark(observer,e1,'2027-08-02'),null)
    assert.deepEqual(await state(observer,aug.id),prior)
  } finally {
    await observer.query('ALTER TABLE public.monthly_salary ENABLE TRIGGER lock_salary_employee_v1')
  }
  pass('A disabled payroll guard stops both attendance paths before writing')
}
