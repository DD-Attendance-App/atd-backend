/** Resolve calendar date + hour in a company IANA timezone (e.g. Asia/Kolkata). */
export type LocalClock = {
  date: string
  hour: number
  minute: number
  timeZone: string
}

export function companyLocalClock(timeZone: string, at: Date = new Date()): LocalClock {
  const tz = timeZone?.trim() || 'Asia/Kolkata'
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(at)
    const get = (type: string) => parts.find(p => p.type === type)?.value ?? ''
    const date = `${get('year')}-${get('month')}-${get('day')}`
    const hour = Number(get('hour'))
    const minute = Number(get('minute'))
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(hour)) {
      return fallbackUtc(at, tz)
    }
    return { date, hour, minute, timeZone: tz }
  } catch {
    return fallbackUtc(at, 'UTC')
  }
}

function fallbackUtc(at: Date, timeZone: string): LocalClock {
  return {
    date: at.toISOString().slice(0, 10),
    hour: at.getUTCHours(),
    minute: at.getUTCMinutes(),
    timeZone,
  }
}

/** Previous calendar day in the same timezone. */
export function previousLocalDate(date: string): string {
  const t = Date.parse(date + 'T12:00:00Z')
  return new Date(t - 86400000).toISOString().slice(0, 10)
}

/** Local calendar dates from anchor backward, inclusive (today first). Capped 1–62. */
export function localDatesLookback(anchorDate: string, lookbackDays: number): string[] {
  const n = Math.max(1, Math.min(62, Math.floor(lookbackDays) || 1))
  const out: string[] = []
  let d = anchorDate
  for (let i = 0; i < n; i++) {
    out.push(d)
    if (i < n - 1) d = previousLocalDate(d)
  }
  return out
}
