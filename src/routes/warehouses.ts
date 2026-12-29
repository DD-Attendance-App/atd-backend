import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import { getDb } from '../db/supabase.js'
import { getWriteCompanyId } from '../lib/tenant-context.js'
import { assertWarehouseAccess, canAccessAllWarehouses } from '../lib/warehouse-scope.js'

function isMissingRelation(message: string) {
  return /relation .* does not exist|Could not find the table/i.test(message)
}

export const warehouseRoutes: FastifyPluginAsync = async (app) => {
  app.get('/api/admin/warehouses', {
    preHandler: [app.authenticateAdmin, app.requirePermission('dashboard:view')],
  }, async (req, reply) => {
    let query = getDb()
      .from('warehouses')
      .select('id, code, name, address, is_active, created_at, company_id')
      .order('name')

    const admin = req.admin!
    if (admin.company_id && (!canAccessAllWarehouses(admin) || req.headers['x-company-id'])) {
      // A requested company must have been resolved by the authenticated membership check.
      if (req.headers['x-company-id'] && req.headers['x-company-id'] !== admin.company_id) {
        return reply.code(403).send({ error: 'Company access required.' })
      }
      query = query.eq('company_id', admin.company_id)
    } else if (!admin.is_super_admin) {
      if (req.headers['x-company-id']) return reply.code(403).send({ error: 'Company access required.' })
      if (admin.warehouse_ids.length === 0) {
        return { warehouses: [], setupRequired: false }
      }
      query = query.in('id', admin.warehouse_ids)
    }

    const { data, error } = await query

    if (error) {
      if (isMissingRelation(error.message)) {
        return { warehouses: [], setupRequired: true, message: error.message }
      }
      if (/column .*company_id/i.test(error.message)) {
        if (req.headers['x-company-id']) return reply.code(503).send({ error: 'Cannot verify warehouse company.' })
        let q2 = getDb().from('warehouses').select('id, code, name, address, is_active, created_at').order('name')
        if (!admin.is_super_admin) {
          if (admin.warehouse_ids.length === 0) return { warehouses: [], setupRequired: false }
          q2 = q2.in('id', admin.warehouse_ids)
        }
        const retry = await q2
        if (retry.error) return reply.code(500).send({ error: retry.error.message })
        return { warehouses: retry.data ?? [], setupRequired: false }
      }
      return reply.code(500).send({ error: error.message })
    }
    return { warehouses: data ?? [], setupRequired: false }
  })

  app.post('/api/admin/warehouses', {
    preHandler: [app.authenticateAdmin, app.requirePermission('org:manage')],
  }, async (req, reply) => {
    const scope = await getWriteCompanyId(req, reply)
    if (!scope.ok) return

    const schema = z.object({
      code: z.string().min(1),
      name: z.string().min(1),
      address: z.string().optional().nullable(),
    })
    const parsed = schema.safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: 'code and name required' })

    const clean = parsed.data.code.toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 12)
    const db = getDb()
    const insertRow: Record<string, unknown> = {
      code: clean,
      name: parsed.data.name,
      address: parsed.data.address || null,
      is_active: true,
    }
    if (!scope.legacy && scope.companyId) insertRow.company_id = scope.companyId

    const { data, error } = await db
      .from('warehouses')
      .insert(insertRow)
      .select('id, code, name, address, is_active')
      .single()

    if (error) {
      if (isMissingRelation(error.message)) {
        return reply.code(400).send({
          error: 'Organization tables missing. Run docs/schema/compat-legacy-db.sql in Supabase.',
          setupRequired: true,
        })
      }
      return reply.code(500).send({ error: error.message })
    }

    if (req.admin?.id) {
      await db.from('warehouse_members').upsert({
        warehouse_id: data.id,
        user_id: req.admin.id,
        role: 'owner',
      }, { onConflict: 'warehouse_id,user_id' })
    }

    return { success: true, warehouse: data }
  })

  app.patch('/api/admin/warehouses/:id', {
    preHandler: [app.authenticateAdmin, app.requirePermission('org:manage')],
  }, async (req, reply) => {
    const { id } = req.params as { id: string }
    if (!assertWarehouseAccess(req, reply, id)) return

    const schema = z.object({
      name: z.string().optional(),
      address: z.string().optional().nullable(),
      is_active: z.boolean().optional(),
    })
    const parsed = schema.safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: 'Check the submitted values.' })

    const { data, error } = await getDb()
      .from('warehouses')
      .update(parsed.data)
      .eq('id', id)
      .select('id, code, name, address, is_active')
      .maybeSingle()

    if (error) return reply.code(500).send({ error: error.message })
    if (!data) return reply.code(404).send({ error: 'Not found' })
    return { warehouse: data }
  })
}
