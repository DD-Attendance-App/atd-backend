import type { FastifyPluginAsync } from 'fastify'
import multipart from '@fastify/multipart'
import { getDb } from '../db/supabase.js'
import { readMultipartFile } from '../lib/expense-proofs.js'
import {
  adminAvatarAllowed,
  avatarPathForAdmin,
  avatarPathForEmployee,
  employeeAvatarAllowed,
  extForMime,
  missingAvatarColumn,
  removeAvatarObject,
  signedAvatarUrl,
  uploadAvatar,
} from '../lib/profile-avatars.js'

export const profileAvatarRoutes: FastifyPluginAsync = async (app) => {
  await app.register(multipart, { limits: { fileSize: 2 * 1024 * 1024 } })

  app.post('/api/auth/profile/avatar', {
    preHandler: [app.authenticateAdmin],
  }, async (req, reply) => {
    const file = await req.file()
    if (!file) return reply.code(400).send({ error: 'Photo file required' })
    const part = await readMultipartFile(file)
    const ext = extForMime(part.mime)
    const path = avatarPathForAdmin(req.admin!.id, ext)
    try {
      await uploadAvatar({ path, buffer: part.buffer, mime: part.mime })
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : 'Upload failed' })
    }
    const { error } = await getDb().from('user_profiles').update({ avatar_storage_path: path }).eq('id', req.admin!.id)
    if (error && missingAvatarColumn(error.message)) {
      return reply.code(503).send({ error: 'Apply migrations/v16-profile-avatars.sql to enable profile photos.' })
    }
    if (error) return reply.code(400).send({ error: error.message })
    const url = await signedAvatarUrl(path, { kind: 'admin', userId: req.admin!.id })
    return { avatar_url: url, avatar_storage_path: path }
  })

  app.delete('/api/auth/profile/avatar', {
    preHandler: [app.authenticateAdmin],
  }, async (req, reply) => {
    const { data } = await getDb().from('user_profiles').select('avatar_storage_path').eq('id', req.admin!.id).maybeSingle()
    const path = (data?.avatar_storage_path as string | null) ?? null
    if (path && adminAvatarAllowed(path, req.admin!.id)) await removeAvatarObject(path)
    const { error } = await getDb().from('user_profiles').update({ avatar_storage_path: null }).eq('id', req.admin!.id)
    if (error && missingAvatarColumn(error.message)) {
      return reply.code(503).send({ error: 'Apply migrations/v16-profile-avatars.sql to enable profile photos.' })
    }
    if (error) return reply.code(400).send({ error: error.message })
    return { ok: true }
  })

  app.post('/api/auth/employee/profile/avatar', {
    preHandler: [app.authenticateEmployee],
  }, async (req, reply) => {
    const emp = req.employee!
    if (!emp.company_id) return reply.code(400).send({ error: 'Missing company' })
    const file = await req.file()
    if (!file) return reply.code(400).send({ error: 'Photo file required' })
    const part = await readMultipartFile(file)
    const ext = extForMime(part.mime)
    const path = avatarPathForEmployee(emp.company_id, emp.id, ext)
    try {
      await uploadAvatar({ path, buffer: part.buffer, mime: part.mime })
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : 'Upload failed' })
    }
    const { error } = await getDb().from('employees').update({ avatar_storage_path: path }).eq('id', emp.id).eq('company_id', emp.company_id)
    if (error && missingAvatarColumn(error.message)) {
      return reply.code(503).send({ error: 'Apply migrations/v16-profile-avatars.sql to enable profile photos.' })
    }
    if (error) return reply.code(400).send({ error: error.message })
    const url = await signedAvatarUrl(path, { kind: 'employee', companyId: emp.company_id, employeeId: emp.id })
    return { avatar_url: url }
  })

  app.delete('/api/auth/employee/profile/avatar', {
    preHandler: [app.authenticateEmployee],
  }, async (req, reply) => {
    const emp = req.employee!
    if (!emp.company_id) return reply.code(400).send({ error: 'Missing company' })
    const { data } = await getDb().from('employees').select('avatar_storage_path').eq('id', emp.id).maybeSingle()
    const path = (data?.avatar_storage_path as string | null) ?? null
    if (path && employeeAvatarAllowed(path, emp.company_id, emp.id)) await removeAvatarObject(path)
    const { error } = await getDb().from('employees').update({ avatar_storage_path: null }).eq('id', emp.id).eq('company_id', emp.company_id)
    if (error && missingAvatarColumn(error.message)) {
      return reply.code(503).send({ error: 'Apply migrations/v16-profile-avatars.sql to enable profile photos.' })
    }
    if (error) return reply.code(400).send({ error: error.message })
    return { ok: true }
  })
}