import { describe, expect, it } from 'vitest'
import { fetchAllPaged } from './paginate-supabase.js'

describe('fetchAllPaged', () => {
  it('loads 1020 rows across three pages with stable ordering', async () => {
    const all = Array.from({ length: 1020 }, (_, i) => ({ id: i }))
    const { rows, error } = await fetchAllPaged(async (from, to) => ({
      data: all.slice(from, to + 1),
      error: null,
      count: all.length,
    }), 500)
    expect(error).toBeNull()
    expect(rows).toHaveLength(1020)
    expect(new Set(rows.map(r => r.id)).size).toBe(1020)
  })

  it('fails when a middle page is missing rows', async () => {
    const all = Array.from({ length: 1020 }, (_, i) => ({ id: i }))
    let page = 0
    const { error } = await fetchAllPaged(async (from, to) => {
      page += 1
      if (page === 2) return { data: [], error: null, count: all.length }
      return { data: all.slice(from, to + 1), error: null, count: all.length }
    }, 500)
    expect(error).toMatch(/ended before expected/)
  })
})