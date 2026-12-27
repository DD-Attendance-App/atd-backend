import assert from 'node:assert/strict'
import { companyRoles, reviewRoles } from './lib/candidate-policy.mjs'
import { A, B, e1, eB, w1, wB, reviewer, save, set, mark, rejects, contested } from './lib/cases.mjs'

async function issue(c, from, to = null, kind = 'leave', status = 'L', hours = null) {
  const { rows } = await c.query(`
    INSERT INTO attendance_requests(company_id,employee_id,request_type,date_from,date_to,requested_status,ot_hours)
    VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`, [A,e1,kind,from,to,status,hours])
  return rows[0].id
}

// Use database calendar dates and preserve SQL NULLs, including a missing date_to.
async function preview(c, id) {
  const { rows } = await c.query(`
    SELECT jsonb_build_object('id',q.id,'employee_id',q.employee_id,'warehouse_id',e.warehouse_id,
      'request_type',q.request_type,'date_from',q.date_from,'date_to',q.date_to,
      'requested_status',q.requested_status,'ot_hours',q.ot_hours,'reason',q.reason,
      'marks',coalesce((SELECT jsonb_object_agg(to_char(m.date,'YYYY-MM-DD'),
        jsonb_build_object('revision',m.revision,'ot_hours',m.ot_hours,'status',m.status))
        FROM attendance_records m WHERE m.employee_id=q.employee_id AND m.company_id=q.company_id
        AND m.date BETWEEN q.date_from AND coalesce(q.date_to,q.date_from)), '{}'::jsonb)) AS r
    FROM attendance_requests q JOIN employees e ON e.id=q.employee_id WHERE q.id=$1`,[id])
  assert.equal(rows.length,1)
  return rows[0].r
}
async function review(c, p, decision = 'approved', sites = [w1]) {
  const res = await c.query(`
    SELECT public.review_attendance_request_v1(
      $1::uuid,$2::uuid,$3::uuid[],$4::uuid,$5::text,$6::text,$7::jsonb) AS r`,
    [p.id,A,sites,reviewer,decision,decision === 'rejected' ? 'no' : null,JSON.stringify(p)])
  return res.rows[0].r
}
async function state(c,id) {
  const result = await c.query(`SELECT to_jsonb(q) AS req,
    COALESCE((SELECT jsonb_agg(to_jsonb(a) ORDER BY a.date) FROM attendance_records a
        WHERE a.employee_id=q.employee_id AND a.date BETWEEN q.date_from AND coalesce(q.date_to,q.date_from)),
        '[]'::jsonb) AS marks FROM attendance_requests q WHERE id=$1`,[id])
  assert.equal(result.rowCount,1)
  return result.rows[0]
}
function decisionIs(r,status) {
  assert.equal(r.status,status)
  assert.equal(r.reviewed_by,reviewer)
  assert.ok(r.reviewed_at)
}

export async function runReviewScenarios(ctx) {
  const { writer, observer, rival, pass } = ctx
  const sql = (s,v) => observer.query(s,v)
  await sql("INSERT INTO auth.users (id,email) VALUES ($1,'reviewer@example.invalid')",[reviewer])
  await sql("INSERT INTO user_profiles (id,role,is_active,is_super_admin) VALUES ($1,'admin',true,false)",[reviewer])
  await sql("INSERT INTO company_members (company_id,user_id,role,is_active) VALUES ($1,$2,'admin',true)",[A,reviewer])
  await sql("INSERT INTO warehouse_members (warehouse_id,user_id,role) VALUES ($1,$2,'admin')",[w1,reviewer])
  const request = async (...params) => preview(observer,await issue(observer,...params))
  const inspect = p => state(observer,p.id)
  const approve = p => review(writer,p)

  const leave = await request('2026-07-01','2026-07-03')
  const initial = await inspect(leave)
  await rejects(review(writer,leave,'approved',[wB]), 'PT403','Employee unavailable')
  assert.deepEqual(await inspect(leave),initial)
  await sql('UPDATE company_members SET is_active=false WHERE user_id=$1 AND company_id=$2',[reviewer,A])
  await rejects(approve(leave),'PT403','Company access changed')
  assert.deepEqual(await inspect(leave),initial)
  await sql('UPDATE company_members SET is_active=true WHERE user_id=$1 AND company_id=$2',[reviewer,A])
  pass('Revoked membership cannot review')
  if (ctx.candidate) {
    // Check both allowed and denied roles on the same unchanged preview.
    // Roll back each allowed decision so no role can benefit from a prior one.
    try {
      for (const profile of ['admin','manager','viewer']) {
        await sql('UPDATE user_profiles SET role=$2 WHERE id=$1',[reviewer,profile])
        for (const membership of companyRoles) {
          await sql('UPDATE company_members SET role=$3 WHERE user_id=$1 AND company_id=$2',[reviewer,A,membership])
          if (reviewRoles.includes(membership)) {
            await writer.query('BEGIN')
            try {
              const approved=await approve(leave)
              assert.equal(approved.applied,3)
              decisionIs(approved,'approved')
            } finally { await writer.query('ROLLBACK') }
          } else {
            await rejects(approve(leave),'PT403','Company access changed')
            await rejects(review(writer,leave,'rejected'),'PT403','Company access changed')
          }
          assert.deepEqual(await inspect(leave),initial)
        }
      }
    } finally {
      await sql("UPDATE user_profiles SET role='admin' WHERE id=$1",[reviewer])
      await sql("UPDATE company_members SET role='admin' WHERE user_id=$1 AND company_id=$2",[reviewer,A])
    }
    pass('18 profile and company role combinations, including demotion after preview')
  }
  const receipt = await approve(leave)
  assert.equal(receipt.applied,3)
  assert.equal(receipt.request_id,leave.id)
  decisionIs(receipt,'approved')
  const approved = await inspect(leave)
  decisionIs(approved.req,'approved')
  assert.equal(approved.marks.length,3)
  assert.ok(approved.marks.every(m=>m.status==='L' && m.revision && m.company_id===A))
  await rejects(approve(leave),'PT409','Request changed')
  assert.deepEqual(await inspect(leave),approved)
  const overlap = await request('2026-07-02','2026-07-04')
  await rejects(approve(overlap),'PT409','Approved request overlaps')
  assert.equal((await inspect(overlap)).req.status,'pending')
  await rejects(save(writer,'2026-07-01',[set(e1,w1,'H',approved.marks[0].revision)]),'PT409','protected')
  pass('Warehouse denial, three days approved, replay, overlap and protected day')

  const half = await request('2026-08-01',null,'half_day',null)
  assert.equal(half.date_to,null)
  const rejection = await review(writer,half,'rejected')
  assert.equal(rejection.applied,0)
  decisionIs(rejection,'rejected')
  const denied = await inspect(half)
  decisionIs(denied.req,'rejected')
  assert.equal(denied.req.review_note,'no')
  assert.deepEqual(denied.marks,[])
  pass('Single-day rejection with a NULL end date')
  const locked = await request('2026-09-01')
  await rejects(approve(locked),'PT409','Finalized payroll')
  assert.equal((await inspect(locked)).req.status,'pending')
  pass('Approval respects finalized payroll')

  // Each fault is an autocommit RPC. No outer rollback can mask partial writes.
  await save(writer,'2026-10-01',[set(e1,w1)])
  await sql("UPDATE attendance_records SET notes='keep',ot_hours=1.5 WHERE employee_id=$1 AND date='2026-10-01'",[e1])
  const fault = await request('2026-10-01','2026-10-03')
  const before = await inspect(fault)
  for (const [name, target] of [
    ['day two', "INSERT OR UPDATE ON attendance_records FOR EACH ROW WHEN (NEW.date = DATE '2026-10-02')"],
    ['decision', "UPDATE ON attendance_requests FOR EACH ROW WHEN (NEW.status = 'approved')"],
  ]) {
    const table = name === 'decision' ? 'attendance_requests' : 'attendance_records'
    await sql(`CREATE OR REPLACE FUNCTION public.test_abort_v1() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE SQLSTATE 'P7701' USING MESSAGE='synthetic rollback'; END $$;
      CREATE TRIGGER inject_failure BEFORE ${target} EXECUTE FUNCTION public.test_abort_v1()`)
    try {
      await rejects(approve(fault),'P7701','synthetic rollback')
      assert.deepEqual(await inspect(fault),before)
    } finally {
      await sql('DROP TRIGGER inject_failure ON '+table)
    }
    pass('Forced rollback on '+name+' including notes, revisions and pending state')
  }
  assert.equal((await approve(fault)).applied,3)
  const recovered = await inspect(fault)
  assert.equal(recovered.marks[0].notes,'keep')
  assert.equal(recovered.marks[0].ot_hours,1.5)
  const ot = await request('2026-10-10',null,'ot_claim',null,2)
  await approve(ot)
  const once = await inspect(ot)
  assert.equal(once.marks[0].ot_hours,2)
  await rejects(approve(ot),'PT409','Request changed')
  assert.deepEqual(await inspect(ot),once)
  pass('Retry after rollback and replay after committed overtime')

  for (const [day,decision] of [['2026-11-01','approved'],['2026-11-02','rejected']]) {
    const p = await request(day)
    await contested(ctx,()=>approve(p),()=>review(rival,p,decision),'Request changed')
    const final = await inspect(p)
    decisionIs(final.req,'approved')
    assert.equal(final.marks.length,1)
    pass('Competing approve vs '+decision)
  }
  const manual = await request('2026-11-03')
  await contested(ctx,()=>save(writer,manual.date_from,[set(e1,w1)]),()=>review(rival,manual),'Mark changed')
  assert.equal((await inspect(manual)).req.status,'pending')
  assert.equal((await mark(observer,e1,manual.date_from)).status,'P')
  const first = await request('2026-11-04')
  await contested(ctx,()=>approve(first),()=>save(rival,first.date_from,[set(e1,w1)]),'protected')
  assert.equal((await mark(observer,e1,first.date_from)).status,'L')
  pass('Manual edit vs approval in both orders')

  // Hold the lock past the RPC lock_timeout and check that neither write committed.
  const timeout = await request('2026-11-06')
  const original = await inspect(timeout)
  await writer.query('BEGIN')
  try {
    await save(writer,timeout.date_from,[set(e1,w1)])
    await rejects(review(rival,timeout),'55P03')
  } finally {
    await writer.query('ROLLBACK')
  }
  assert.deepEqual(await inspect(timeout),original)
  pass('Controlled lock timeout (55P03), no partial decision')
  const cross = await request('2026-11-05')
  if (ctx.candidate) {
    async function independent(first,second) {
      await writer.query('BEGIN')
      try {
        await first()
        // Deliberately do not release A before B completes. A table-wide
        // conflict must hit the existing three-second timeout and fail.
        await second()
        await writer.query('COMMIT')
      } catch (e) {
        await writer.query('ROLLBACK')
        throw e
      }
    }
    await independent(()=>approve(cross),async()=>{
      const out=await save(rival,cross.date_from,[set(eB,wB)],B,[wB])
      assert.equal(out.length,1)
      assert.equal((await mark(observer,eB,cross.date_from)).company_id,B)
      assert.equal(await mark(observer,e1,cross.date_from),null)
    })
    assert.equal((await mark(observer,e1,cross.date_from)).status,'L')
    const reverse=await request('2026-11-07')
    await independent(()=>save(writer,reverse.date_from,[set(eB,wB)],B,[wB]),async()=>{
      assert.equal((await review(rival,reverse)).applied,1)
      assert.equal((await mark(observer,e1,reverse.date_from)).status,'L')
      assert.equal(await mark(observer,eB,reverse.date_from),null)
    })
    assert.equal((await mark(observer,eB,reverse.date_from)).status,'P')
    pass('Unrelated company commits before the other transaction ends in both orders')

    const external=await request('2026-11-08')
    await contested(ctx,
      ()=>writer.query("UPDATE public.attendance_requests SET status='approved' WHERE id=$1",[external.id]),
      ()=>save(rival,external.date_from,[set(e1,w1)]),'protected')
    assert.equal(await mark(observer,e1,external.date_from),null)
    pass('Approval outside the RPC still serializes with the same employee register')

    await sql('ALTER TABLE public.attendance_requests DISABLE TRIGGER lock_approved_employee_v1')
    try {
      await rejects(save(writer,'2026-11-09',[set(e1,w1)]),'PT503','Request lock prerequisite unavailable')
      assert.equal(await mark(observer,e1,'2026-11-09'),null)
    } finally {
      await sql('ALTER TABLE public.attendance_requests ENABLE TRIGGER lock_approved_employee_v1')
    }
    pass('Missing request lock guard stops the register before writing')
    return
  }
  const out = await contested(ctx,()=>approve(cross),()=>save(rival,cross.date_from,[set(eB,wB)],B,[wB]))
  assert.equal(out.length,1)
  assert.equal((await mark(observer,eB,cross.date_from)).company_id,B)
  assert.equal((await mark(observer,e1,cross.date_from)).status,'L')
  console.warn('REVIEW: unrelated companies waited for a table lock. Both writes committed after release.')
  pass('Cross-company persistence after measured lock wait')
}

export { issue, preview, review, state }
