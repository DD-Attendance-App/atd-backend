// The isolated runner creates all clients and closes them in its outer finally.
import assert from 'node:assert/strict'
import { A, B, e1, e2, eB, w1, w2, wB, set, clear, save, mark, rejects, contested } from './lib/cases.mjs'

export async function runSaveAttendanceRegression(ctx) {
  const { writer, observer, rival, pass } = ctx
  const write = (day, ...changes) => save(writer, day, changes)
  const read = (id, day) => mark(observer, id, day)
  for (const reverse of [false, true]) {
    const day = reverse ? '2026-06-02' : '2026-06-01'
    // SQL sorts by employee_id. Swap which employee already has a mark.
    const [id, wh, otherId, otherWh] = reverse ? [e2, w2, e1, w1] : [e1, w1, e2, w2]
    const [old] = await write(day, set(id, wh))
    assert.ok(old.revision)
    const update = set(id, wh, 'L', old.revision)
    const insert = set(otherId, otherWh, 'H')
    const out = await write(day, ...(reverse ? [insert, update] : [update, insert]))
    assert.equal(out.length, 2)
    const a = await read(id, day)
    const b = await read(otherId, day)
    assert.equal(a.status, 'L')
    assert.equal(b.status, 'H')
    assert.ok(b.revision && a.revision && a.revision !== old.revision)
    assert.equal(out.find(x => x.employee_id === id)?.revision, a.revision)
    assert.equal(out.find(x => x.employee_id === otherId)?.revision, b.revision)
    pass(reverse ? 'Mixed insert then update' : 'Mixed update then insert')
  }
  const day = '2026-06-03'
  const inserted = await write(day, set(e1, w1), set(e2, w2))
  assert.equal(inserted.length, 2)
  assert.ok(inserted.every(r => r.revision && r.status === 'P'))
  const old = await read(e1, day)
  const second = await read(e2, day)
  assert.ok(old.revision && second.revision)
  pass('Two inserts and independent readback')
  const ghost = '00000000-0000-4000-8000-000000000099'
  await rejects(write(day, set(e1, w1, 'H', old.revision), set(e2, w2, 'L', ghost)), 'PT409', 'stale')
  assert.deepEqual(await read(e1, day), old)
  assert.deepEqual(await read(e2, day), second)
  await rejects(write('2026-06-04', set(e2,w2,'P',ghost)), 'PT409', 'stale')
  assert.equal(await read(e2,'2026-06-04'), null)
  pass('Stale batch and missing expected row')
  await rejects(save(writer,'2026-06-04',[set(eB,wB)],A,[wB]), 'PT409','moved')
  await rejects(save(writer,'2026-06-04',[set(e1,w1)],A,[w2]), 'PT409','moved')
  assert.equal(await read(eB,'2026-06-04'), null)
  assert.equal(await read(e1,'2026-06-04'), null)
  pass('Company and warehouse boundaries')
  const [cleared] = await write(day, clear(old.revision))
  assert.equal(cleared.revision,null)
  assert.equal(await read(e1,day),null)
  pass('Explicit clear persists')
  await observer.query("UPDATE attendance_records SET notes='keep', ot_hours=2 WHERE employee_id=$1 AND date=$2", [e2,day])
  const meta = await read(e2,day)
  assert.notEqual(meta.revision,second.revision)
  await rejects(write(day, { ...clear(meta.revision), employee_id:e2, warehouse_id:w2 }), 'PT409','metadata')
  assert.deepEqual(await read(e2,day),meta)
  pass('Metadata-only revision rotation and protected clear')

  const race = '2026-06-06'
  await contested(ctx, () => write(race,set(e1,w1)), () => save(rival,race,[set(e1,w1,'H')]), 'stale')
  const winner = await read(e1,race)
  assert.equal(winner.status,'P')
  await contested(ctx, () => write(race,clear(winner.revision)),
    () => save(rival,race,[set(e1,w1,'H',winner.revision)]), 'stale')
  assert.equal(await read(e1,race),null)
  pass('Independent writers compete on insert and clear versus edit')

  await observer.query('INSERT INTO monthly_salary (employee_id,year,month,is_finalized) VALUES ($1,2026,9,true)',[e1])
  await rejects(write('2026-09-01',set(e1,w1)), 'PT409','protected')
  assert.equal(await read(e1,'2026-09-01'),null)
  await save(writer,'2026-09-01',[set(eB,wB)],B,[wB])
  assert.equal((await read(eB,'2026-09-01')).company_id,B)
  pass('Finalized payroll and independent company')
}
