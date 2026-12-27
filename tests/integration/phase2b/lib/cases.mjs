import assert from 'node:assert/strict'

export const A = 'c1111111-1111-4111-8111-111111111101'
export const B = 'c2222222-2222-4222-8222-222222222202'
export const e1 = 'e1111111-1111-4111-8111-111111111101'
export const e2 = 'e1111112-1111-4111-8111-111111111112'
export const eB = 'e2222221-2222-4222-8222-222222222221'
export const w1 = 'b1111111-1111-4111-8111-111111111111'
export const w2 = 'b1111112-1111-4111-8111-111111111112'
export const wB = 'b2222221-2222-4222-8222-222222222221'
export const reviewer = 'f1111111-1111-4111-8111-111111111111'
export const set = (employee_id, warehouse_id, status = 'P', expected = null) =>
  ({ employee_id, warehouse_id, op: 'set', status, expected })
export const clear = (revision) =>
  ({ employee_id: e1, warehouse_id: w1, op: 'clear', expected: revision, status: null })

export async function save(client, day, changes, company = A, sites = [w1, w2]) {
  const res = await client.query(
    'SELECT public.save_attendance_day_v1($1::uuid,$2::uuid[],$3::date,$4::jsonb) r',
    [company, sites, day, JSON.stringify(changes)])
  return res.rows[0].r
}
export async function mark(observer, id, day) {
  const r = await observer.query('SELECT to_jsonb(a) AS r FROM attendance_records a WHERE employee_id=$1 AND date=$2', [id, day])
  assert.ok(r.rowCount <= 1)
  return r.rows[0]?.r ?? null
}
export async function rejects(promise, code, message) {
  await assert.rejects(promise, e => e.code === code && (!message || e.message === message),
    'Expected SQLSTATE ' + code + (message ? ' (' + message + ')' : ''))
}

// Keep the first writer uncommitted until the second is observed waiting.
// Observe actual blockers using a third connection, never a timer alone.
export async function contested({ writer, rival, observer }, first, second, expectedError) {
  const pid = async c => (await c.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
  const left = await pid(writer)
  const right = await pid(rival)
  assert.notEqual(left, right)
  await writer.query('BEGIN')
  let pending
  try {
    await first()
    pending = second().then(value => ({value}), error => ({error}))
    const until = Date.now() + 2100
    let waiting = false
    do {
      const row = await observer.query('SELECT $1::int = ANY(pg_blocking_pids($2::int)) AS waiting', [left, right])
      waiting = row.rows[0].waiting
      if (!waiting) await new Promise(resolve => setTimeout(resolve, 20))
    } while (!waiting && Date.now() < until)
    assert.ok(waiting, 'Did not observe the expected lock wait')
    await writer.query('COMMIT')
  } catch (err) {
    await writer.query('ROLLBACK')
    if (pending) await pending
    throw err
  }
  const { error, value } = await pending
  if (expectedError) {
    assert.equal(error?.code, 'PT409')
    assert.equal(error?.message, expectedError)
  } else if (error) throw error
  return value
}
