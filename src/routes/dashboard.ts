import type { FastifyPluginAsync } from 'fastify'
import { resolveWorkTimeZone } from '../lib/workforce-local-time.js'
import { companyLocalClock } from '../lib/company-local-time.js'
import { getDb } from '../db/supabase.js'
import { aggregateSalaryTotals } from '../lib/salary-totals.js'
import { resolveWarehouseFilter } from '../lib/warehouse-scope.js'
import { computeSalarySummaries } from '../services/salary.js'

export const dashboardRoutes: FastifyPluginAsync = async (app) => {
  app.get('/api/admin/dashboard', {
    preHandler: [app.authenticateAdmin, app.requirePermission('dashboard:view')],
  }, async (req, reply) => {
    const q = req.query as { warehouse_id?: string }
    const scope = resolveWarehouseFilter(req.admin!, q.warehouse_id, reply)
    if (!scope.ok) return

    const db = getDb()
    const companyId = req.admin!.company_id
    if (!companyId) return reply.code(403).send({ error: 'Select a company first.' })
    const timezone = await resolveWorkTimeZone(companyId, scope.filterIds?.length === 1 ? scope.filterIds[0] : null)
    const todayStr = companyLocalClock(timezone).date
    const month = Number(todayStr.slice(5, 7))
    const year = Number(todayStr.slice(0, 4))
    let empIdQuery = db.from('employees').select('id').eq('company_id', companyId).eq('is_active', true)
    if (scope.filterIds?.length === 1) empIdQuery = empIdQuery.eq('warehouse_id', scope.filterIds[0])
    else if (scope.filterIds && scope.filterIds.length > 1) empIdQuery = empIdQuery.in('warehouse_id', scope.filterIds)

    const { data: empRows, error: empErr } = await empIdQuery
    if (empErr || !empRows) return reply.code(500).send({ error: 'Unable to load employees. Please retry.' })
    const empIds = empRows.map(e => e.id)
    if (empIds.length === 0) {
      return {
        today: todayStr,
        month,
        year,
        kpis: { totalEmp: 0, presentToday: 0, notMarked: 0, pendingReq: 0, balanceDue: 0 },
        recentRequests: [],
      }
    }

    let empCountQ = db.from('employees').select('*', { count: 'exact', head: true })
      .eq('company_id', companyId).eq('is_active', true)
    if (scope.filterIds?.length === 1) empCountQ = empCountQ.eq('warehouse_id', scope.filterIds[0])
    else if (scope.filterIds && scope.filterIds.length > 1) empCountQ = empCountQ.in('warehouse_id', scope.filterIds)

    let todayAttQ = db.from('attendance_records').select('employee_id, status').eq('company_id', companyId).eq('date', todayStr).in('employee_id', empIds)

    let pendingQ = db.from('attendance_requests').select('*, employees!inner(id, warehouse_id)', { count: 'exact', head: true }).eq('company_id', companyId).eq('employees.company_id', companyId).eq('status', 'pending')
    if (scope.filterIds?.length === 1) pendingQ = pendingQ.eq('employees.warehouse_id', scope.filterIds[0])
    else if (scope.filterIds && scope.filterIds.length > 1) pendingQ = pendingQ.in('employees.warehouse_id', scope.filterIds)

    let recentQ = db.from('attendance_requests')
      .select('id, request_type, status, date_from, date_to, created_at, employees!inner(name, emp_code, warehouse_id)')
      .eq('company_id', companyId).eq('employees.company_id', companyId).eq('status', 'pending')
      .order('created_at', { ascending: false })
      .limit(5)
    if (scope.filterIds?.length === 1) recentQ = recentQ.eq('employees.warehouse_id', scope.filterIds[0])
    else if (scope.filterIds && scope.filterIds.length > 1) recentQ = recentQ.in('employees.warehouse_id', scope.filterIds)

    try {
      const salarySummariesPromise = computeSalarySummaries(empIds, companyId, month, year)

      const [
        { count: totalEmp },
        { data: todayAtt },
        { count: pendingReq },
        salarySummaries,
        { data: recentRequests },
      ] = await Promise.all([empCountQ, todayAttQ, pendingQ, salarySummariesPromise, recentQ])

      const presentToday = (todayAtt ?? []).filter(r =>
        ['P', '2P', 'OT', '2OT'].includes(r.status),
      ).length
      const markedToday = todayAtt?.length ?? 0
      const notMarked = Math.max(0, (totalEmp ?? 0) - markedToday)
      const totalBalance = aggregateSalaryTotals(salarySummaries).balance

      return {
        today: todayStr,
        month,
        year,
        kpis: {
          totalEmp: totalEmp ?? 0,
          presentToday,
          notMarked,
          pendingReq: pendingReq ?? 0,
          balanceDue: totalBalance,
        },
        recentRequests: recentRequests ?? [],
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : 'Unable to load dashboard. Please retry.'
      return reply.code(500).send({ error: message })
    }
  })
}
