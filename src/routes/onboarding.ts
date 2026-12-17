import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import { getDb } from '../db/supabase.js'

function slugify(name: string) {
  const s = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48)
  return s || `company-${Date.now()}`
}

function friendlyWorkspaceError(message: string): string {
  const m = message.trim()
  if (/uq_warehouses_company_code|warehouses.*code|duplicate key.*code/i.test(m)) {
    return 'This site code is already in use. Please choose another code.'
  }
  if (/duplicate key|unique constraint|23505/i.test(m)) {
    return 'We could not create your workspace. Please try again.'
  }
  if (/violates|constraint|pkey/i.test(m) && m.length > 80) {
    return 'We could not create your workspace. Please try again.'
  }
  return m
}

export const onboardingRoutes: FastifyPluginAsync = async (app) => {
  app.post('/api/admin/onboarding/workspace', {
    preHandler: [app.authenticateAdmin],
  }, async (req, reply) => {
    const parsed = z.object({
      company_name: z.string().min(1).max(120),
      site_name: z.string().min(1).max(80),
      code: z.string().min(1).max(12),
    }).safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() })

    const admin = req.admin!
    const db = getDb()
    const cleanCode = parsed.data.code.toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 12) || 'HQ'
    const siteLabel = parsed.data.site_name.trim()
    const whName = `${parsed.data.company_name.trim()} — ${siteLabel}`

    let companyId: string | null = null

    const { data: existingMember } = await db
      .from('company_members')
      .select('company_id')
      .eq('user_id', admin.id)
      .eq('is_active', true)
      .limit(1)
      .maybeSingle()

    if (!existingMember?.company_id) {
      const { data: company, error: cErr } = await db
        .from('companies')
        .insert({
          name: parsed.data.company_name.trim(),
          slug: `${slugify(parsed.data.company_name)}-${admin.id.slice(0, 8)}`,
          owner_user_id: admin.id,
          onboarding_step: 'warehouse',
          status: 'active',
        })
        .select('id')
        .single()

      if (cErr) {
        if (!/relation .* does not exist|Could not find the table/i.test(cErr.message)) {
          return reply.code(500).send({ error: friendlyWorkspaceError(cErr.message) })
        }
      } else {
        companyId = company.id
        await db.from('company_members').upsert({
          company_id: companyId,
          user_id: admin.id,
          role: 'owner',
          is_active: true,
        }, { onConflict: 'company_id,user_id' })
        await db.from('company_entitlements').upsert({
          company_id: companyId,
          plan_code: 'free',
          status: 'active',
          limits_enforced: false,
        }, { onConflict: 'company_id' })
      }
    } else {
      companyId = existingMember.company_id as string
    }

    const insertRow: Record<string, unknown> = {
      code: cleanCode,
      name: whName,
      address: parsed.data.company_name.trim(),
      is_active: true,
    }
    if (companyId) insertRow.company_id = companyId

    const { data: warehouse, error: wErr } = await db
      .from('warehouses')
      .insert(insertRow)
      .select('id, code, name, address, is_active')
      .single()

    if (wErr) {
      if (/column .*company_id/i.test(wErr.message) && companyId) {
        delete insertRow.company_id
        const retry = await db.from('warehouses').insert({
          code: cleanCode,
          name: whName,
          address: parsed.data.company_name.trim(),
          is_active: true,
        }).select('id, code, name, address, is_active').single()
        if (retry.error) {
          return reply.code(400).send({ error: friendlyWorkspaceError(retry.error.message) })
        }
        await db.from('warehouse_members').upsert({
          warehouse_id: retry.data!.id,
          user_id: admin.id,
          role: 'owner',
        }, { onConflict: 'warehouse_id,user_id' })
        if (companyId) {
          await db.from('companies').update({ onboarding_step: 'done' }).eq('id', companyId)
        }
        return { warehouse: retry.data, company_id: companyId }
      }
      const status = /duplicate key|unique constraint|23505|uq_warehouses/i.test(wErr.message) ? 400 : 500
      return reply.code(status).send({ error: friendlyWorkspaceError(wErr.message) })
    }

    await db.from('warehouse_members').upsert({
      warehouse_id: warehouse.id,
      user_id: admin.id,
      role: 'owner',
    }, { onConflict: 'warehouse_id,user_id' })

    if (companyId) {
      await db.from('companies').update({ onboarding_step: 'done' }).eq('id', companyId)
    }

    return { warehouse, company_id: companyId }
  })
}