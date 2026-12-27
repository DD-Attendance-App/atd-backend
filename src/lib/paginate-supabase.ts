/**
 * PostgREST defaults to 1000 rows. Paginate deterministically until exhausted.
 */
export async function fetchAllPaged<T>(
  runPage: (from: number, to: number) => Promise<{ data: T[] | null; error: { message: string } | null; count: number | null }>,
  pageSize = 500,
): Promise<{ rows: T[]; error: string | null }> {
  const rows: T[] = []
  let from = 0
  let total: number | undefined
  for (;;) {
    const to = from + pageSize - 1
    const { data, error, count } = await runPage(from, to)
    if (error) return { rows: [], error: error.message }
    if (count != null) {
      if (total === undefined) total = count
      else if (total !== count) return { rows: [], error: 'Paged read returned inconsistent total count' }
    }
    if (!Array.isArray(data) || data.length > pageSize) {
      return { rows: [], error: 'Invalid page returned by database' }
    }
    const page = data
    if (!page.length) {
      if (total != null && from < total) return { rows: [], error: 'Paged read ended before expected total' }
      break
    }
    rows.push(...page)
    from += page.length
    if (total != null && from > total) return { rows: [], error: 'Paged read exceeded expected total' }
    // The provider can cap each page below the requested size.
    // With an exact total, only the total can end a nonempty read.
    if (total != null ? from === total : page.length < pageSize) break
  }
  return { rows, error: null }
}