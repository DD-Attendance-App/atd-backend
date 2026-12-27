import { getDb } from '../db/supabase.js'
import { companyLocalClock } from './company-local-time.js'

type WallParts = { y: number; m: number; d: number; hour: number; minute: number; second: number }

function partsInZone(at: Date, timeZone: string): WallParts {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  })
  const get = (type: string) => fmt.formatToParts(at).find(p => p.type === type)?.value ?? ''
  return {
    y: Number(get('year')),
    m: Number(get('month')),
    d: Number(get('day')),
    hour: Number(get('hour')),
    minute: Number(get('minute')),
    second: Number(get('second')),
  }
}

function utcMsFromParts(p: WallParts): number {
  return Date.UTC(p.y, p.m - 1, p.d, p.hour, p.minute, p.second)
}

/** Wall clock in IANA zone → UTC epoch ms. */
export function zonedWallClockToUtc(isoDate: string, timeLocal: string, timeZone: string): number {
  const [y, m, d] = isoDate.split('-').map(Number)
  const [hh, mm, ss] = timeLocal.split(':').map(n => Number(n))
  const tz = timeZone?.trim() || 'Asia/Kolkata'
  let utc = Date.UTC(y, m - 1, d, hh ?? 0, mm ?? 0, ss ?? 0)
  for (let i = 0; i < 4; i++) {
    const got = partsInZone(new Date(utc), tz)
    const want = utcMsFromParts({ y, m, d, hour: hh ?? 0, minute: mm ?? 0, second: ss ?? 0 })
    const have = utcMsFromParts(got)
    utc += want - have
  }
  return utc
}

export function instantToLocalDate(isoUtc: string, timeZone: string): string {
  const parts = partsInZone(new Date(isoUtc), timeZone)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${parts.y}-${pad(parts.m)}-${pad(parts.d)}`
}

export function nextLocalDateInZone(isoDate: string, timeZone: string): string {
  const noon = zonedWallClockToUtc(isoDate, '12:00:00', timeZone)
  return instantToLocalDate(new Date(noon + 86_400_000).toISOString(), timeZone)
}

export function localDateForCompanyNow(companyId: string, at: Date = new Date()): Promise<string> {
  return localDateForEmployeeNow(companyId, null, at)
}

export function localDateForEmployeeNow(companyId: string, warehouseId: string | null, at: Date = new Date()): Promise<string> {
  return resolveWorkTimeZone(companyId, warehouseId).then(tz => companyLocalClock(tz, at).date)
}

export async function resolveWorkTimeZone(companyId: string, warehouseId: string | null): Promise<string> {
  if (warehouseId) {
    const { data } = await getDb()
      .from('warehouses')
      .select('timezone, company_id')
      .eq('id', warehouseId)
      .eq('company_id', companyId)
      .maybeSingle()
    const whTz = (data?.timezone as string | null)?.trim()
    if (whTz) return whTz
  }
  const { data: co } = await getDb().from('companies').select('timezone').eq('id', companyId).maybeSingle()
  return (co?.timezone as string)?.trim() || 'Asia/Kolkata'
}

export function timeToMinutes(t: string): number {
  const [h, m] = t.slice(0, 8).split(':').map(Number)
  return h * 60 + m
}