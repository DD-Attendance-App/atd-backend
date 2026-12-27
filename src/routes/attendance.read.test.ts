import Fastify from 'fastify'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { getDb } from '../db/supabase.js'
import { attendanceRoutes } from './attendance.js'

vi.mock('../db/supabase.js', () => ({ getDb: vi.fn() }))

const employees = Array.from({ length: 34 }, (_, i) => `emp-${i}`)
const days = Array.from({ length: 30 }, (_, d) => `2026-04-${String(d + 1).padStart(2, '0')}`)
const records = employees.flatMap(employee_id =>
  days.map(date => ({ employee_id, date, month: 4, year: 2026, status: 'P', company_id: 'co' })))

let calls = 0
const app = Fastify()
app.decorate('authenticateAdmin', async (req) => {
  req.admin = {
    id: 'admin', role: 'admin', is_super_admin: true, permissions: ['attendance:view'],
    warehouse_ids: [], company_ids: ['co'], company_id: 'co', company_role: 'admin',
  }
})
app.decorate('requirePermission', () => async () => {})
app.register(attendanceRoutes)
afterAll(() => app.close())

function mockDb(ids: string[] | null, cap = 1000) {
  calls = 0
  vi.mocked(getDb).mockReturnValue({
    from(table: string) {
      if (table === 'employees') {
        // A company-scoped platform admin needs no warehouse .in() filter.
        const q = {
          select: () => q, eq: () => q, in: () => q,
          data: ids?.map(id => ({ id })) ?? null, error: null,
        }
        return q
      }
      if (table === 'attendance_records') {
        const filters: Record<string, unknown> = {}
        let allowed: string[] = []
        let start = 0
        let end = 0
        const q = {
          select: (_cols: string, opts?: { count?: string }) => {
            expect(opts?.count).toBe('exact')
            return q
          },
          eq: (col: string, value: unknown) => {
            filters[col] = value
            return q
          },
          in: (col: string, values: string[]) => {
            expect(col).toBe('employee_id')
            allowed = values
            return q
          },
          order: () => q,
          range: (from: number, to: number) => {
            calls += 1
            start = from
            end = Math.min(to + 1, from + cap)
            return q
          },
          // Read the page only after all filters, including those after range().
          get data() {
            expect(filters).toMatchObject({ company_id: 'co', month: 4, year: 2026 })
            expect(allowed).toEqual(employees)
            return records.slice(start, end)
          },
          count: records.length, error: null,
        }
        return q
      }
      throw new Error(table)
    },
  } as unknown as ReturnType<typeof getDb>)
}

describe('GET /api/admin/attendance pagination', () => {
  it('confirms an empty employee list without reading other records', async () => {
    mockDb([])
    const res = await app.inject('/api/admin/attendance?month=4&year=2026')
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ records: [], complete: true, count: 0 })
    expect(calls).toBe(0)
  })

  it('does not treat missing employee data as confirmed blanks', async () => {
    mockDb(null)
    const res = await app.inject('/api/admin/attendance?month=4&year=2026')
    expect(res.statusCode).toBe(500)
    expect(calls).toBe(0)
  })

  it.each([1000, 125])('returns all 1020 distinct rows under a %i-row provider cap', async cap => {
    mockDb(employees, cap)

    const res = await app.inject({ method: 'GET', url: '/api/admin/attendance?month=4&year=2026' })
    expect(res.statusCode).toBe(200)
    const body = res.json() as { complete: boolean; count: number; records: { employee_id: string; date: string }[] }
    expect(body.complete).toBe(true)
    expect(body.count).toBe(1020)
    expect(new Set(body.records.map(r => `${r.employee_id}:${r.date}`)).size).toBe(1020)
    expect(calls).toBeGreaterThan(1)
  })
})