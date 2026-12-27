import { getDb } from '../db/supabase.js'
import { assertSafeStorageSegment } from '../lib/expense-proofs.js'

const BUCKET = 'company-branding'
const MAX_BYTES = 512 * 1024
const MIME = new Set(['image/png', 'image/jpeg', 'image/webp'])
const LOGO_NAME = /^logo\.(png|jpe?g|webp)$/i

export function brandingPathAllowedForCompany(path: string, companyId: string): boolean {
  const prefix = `${companyId}/`
  if (!path.startsWith(prefix) || path.includes('..')) return false
  const leaf = path.slice(prefix.length)
  return LOGO_NAME.test(leaf)
}

export type CompanyBranding = {
  name: string
  legal_name: string | null
  business_address: string | null
  business_phone: string | null
  business_email: string | null
  tax_id: string | null
  payslip_footer_note: string | null
  logo_storage_path: string | null
  logo_signed_url?: string | null
}

export async function loadCompanyBranding(companyId: string): Promise<CompanyBranding | null> {
  const { data, error } = await getDb()
    .from('companies')
    .select('name, legal_name, business_address, business_phone, business_email, tax_id, payslip_footer_note, logo_storage_path')
    .eq('id', companyId)
    .maybeSingle()
  if (error || !data) return null
  let logoSigned: string | null = null
  const storedPath = data.logo_storage_path as string | null
  if (storedPath && brandingPathAllowedForCompany(storedPath, companyId)) {
    const { data: signed } = await getDb().storage.from(BUCKET).createSignedUrl(storedPath, 3600)
    logoSigned = signed?.signedUrl ?? null
  }
  return {
    name: data.name as string,
    legal_name: (data.legal_name as string | null) ?? null,
    business_address: (data.business_address as string | null) ?? null,
    business_phone: (data.business_phone as string | null) ?? null,
    business_email: (data.business_email as string | null) ?? null,
    tax_id: (data.tax_id as string | null) ?? null,
    payslip_footer_note: (data.payslip_footer_note as string | null) ?? null,
    logo_storage_path: (data.logo_storage_path as string | null) ?? null,
    logo_signed_url: logoSigned,
  }
}

export async function uploadCompanyLogo(opts: {
  companyId: string
  buffer: Buffer
  mime: string
}): Promise<{ path: string }> {
  if (!MIME.has(opts.mime)) throw new Error('Logo must be PNG, JPEG, or WebP.')
  if (opts.buffer.length > MAX_BYTES) throw new Error('Logo must be under 512 KB.')
  if (opts.buffer.length < 32) throw new Error('Logo file is too small or empty.')
  assertSafeStorageSegment(opts.companyId, 'company id')
  const ext = opts.mime === 'image/png' ? 'png' : opts.mime === 'image/webp' ? 'webp' : 'jpg'
  const path = `${opts.companyId}/logo.${ext}`
  if (!brandingPathAllowedForCompany(path, opts.companyId)) throw new Error('Invalid logo path')
  const db = getDb()
  await db.storage.from(BUCKET).upload(path, opts.buffer, {
    contentType: opts.mime,
    upsert: true,
  })
  const { error } = await db.from('companies').update({ logo_storage_path: path }).eq('id', opts.companyId)
  if (error) throw new Error(error.message)
  return { path }
}

export async function fetchLogoBuffer(companyId: string, path: string | null): Promise<Buffer | null> {
  if (!path || !brandingPathAllowedForCompany(path, companyId)) return null
  const { data, error } = await getDb().storage.from(BUCKET).download(path)
  if (error || !data) return null
  const ab = await data.arrayBuffer()
  return Buffer.from(ab)
}