import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import { getDb } from '../db/supabase.js'

function isMissingRelation(message: string) {
  return /relation .* does not exist|Could not find the table/i.test(message)
}

export const warehouseRoutes: FastifyPluginAsync = async (app) => {
  app.get('/api/admin/warehouses', {
    preHandler: [app.authenticateAdmin, app.requirePermission('dashboard:view')],
  }, async (req, reply) => {
    let query = getDb()
      .from('warehouses')
      .select('id, code, name, address, is_active, created_at')
      .order('name')

    const admin = req.admin!
    if (!admin.is_super_admin) {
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
      return reply.code(500).send({ error: error.message })
    }
    return { warehouses: data ?? [], setupRequired: false }
  })

  app.post('/api/admin/warehouses', {
    preHandler: [app.authenticateAdmin, app.requirePermission('org:manage')],
  }, async (req, reply) => {
    const schema = z.object({
      code: z.string().min(1),
      name: z.string().min(1),
      address: z.string().optional().nullable(),
    })
    const parsed = schema.safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: 'code and name required' })

    const clean = parsed.data.code.toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 12)
    const db = getDb()
    const { data, error } = await db
      .from('warehouses')
      .insert({
        code: clean,
        name: parsed.data.name,
        address: parsed.data.address || null,
        is_active: true,
      })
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
    const schema = z.object({
      name: z.string().optional(),
      address: z.string().optional().nullable(),
      is_active: z.boolean().optional(),
    })
    const parsed = schema.safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() })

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
