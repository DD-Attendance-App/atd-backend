import type { FastifyPluginAsync } from 'fastify'
import { getDb } from '../db/supabase.js'

export const workspaceRoutes: FastifyPluginAsync = async (app) => {
  app.get('/api/admin/workspaces', {
    preHandler: [app.authenticateAdmin],
  }, async (req, reply) => {
    const admin = req.admin!
    const ids = admin.company_ids
    if (!ids.length) {
      return { workspaces: [], active_company_id: admin.company_id }
    }

    const db = getDb()
    const [{ data: companies, error: cErr }, { data: memberships, error: mErr }] = await Promise.all([
      db.from('companies').select('id, name, status').in('id', ids),
      db.from('company_members')
        .select('company_id, role, is_active')
        .eq('user_id', admin.id)
        .eq('is_active', true),
    ])

    if (cErr && !/relation .* does not exist|Could not find the table/i.test(cErr.message)) {
      return reply.code(500).send({ error: cErr.message })
    }
    if (mErr && !/relation .* does not exist|Could not find the table/i.test(mErr.message)) {
      return reply.code(500).send({ error: mErr.message })
    }

    const roleByCompany = new Map(
      (memberships ?? []).map(m => [m.company_id as string, m.role as string]),
    )

    const workspaces = (companies ?? [])
      .filter(c => ids.includes(c.id as string))
      .map(c => ({
        id: c.id,
        name: (c.name as string | null) ?? 'Workspace',
        status: (c.status as string | null) ?? 'active',
        role: roleByCompany.get(c.id as string) ?? null,
      }))
      .sort((a, b) => a.name.localeCompare(b.name))

    return {
      workspaces,
      active_company_id: admin.company_id,
    }
  })
}