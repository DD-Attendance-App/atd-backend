import type { FastifyPluginAsync } from 'fastify'
import { getDb } from '../db/supabase.js'
import { aggregateSalaryTotals } from '../lib/salary-totals.js'
import { applyAdminCompanyEq, resolveWarehouseFilter } from '../lib/warehouse-scope.js'
import { computeEmployeeSalary } from '../services/salary.js'

export const dashboardRoutes: FastifyPluginAsync = async (app) => {
  app.get('/api/admin/dashboard', {
    preHandler: [app.authenticateAdmin, app.requirePermission('dashboard:view')],
  }, async (req, reply) => {
    const q = req.query as { warehouse_id?: string }
    const scope = resolveWarehouseFilter(req.admin!, q.warehouse_id, reply)
    if (!scope.ok) return

    const db = getDb()
    const today = new Date()
    const todayStr = today.toISOString().slice(0, 10)
    const month = today.getMonth() + 1
    const year = today.getFullYear()

    const admin = req.admin!

    let empIdQuery = applyAdminCompanyEq(
      db.from('employees').select('id').eq('is_active', true),
      admin,
    )
    if (scope.filterIds?.length === 1) empIdQuery = empIdQuery.eq('warehouse_id', scope.filterIds[0])
    else if (scope.filterIds && scope.filterIds.length > 1) empIdQuery = empIdQuery.in('warehouse_id', scope.filterIds)

    const { data: empRows, error: empErr } = await empIdQuery
    let empIds: string[]
    if (empErr) {
      if (/column .*company_id/i.test(empErr.message)) {
        let fb = db.from('employees').select('id').eq('is_active', true)
        if (scope.filterIds?.length === 1) fb = fb.eq('warehouse_id', scope.filterIds[0])
        else if (scope.filterIds && scope.filterIds.length > 1) fb = fb.in('warehouse_id', scope.filterIds)
        const retry = await fb
        if (retry.error) return reply.code(500).send({ error: retry.error.message })
        empIds = (retry.data ?? []).map((e: { id: string }) => e.id)
      } else {
        return reply.code(500).send({ error: empErr.message })
      }
    } else {
      empIds = (empRows ?? []).map((e: { id: string }) => e.id)
    }
    if (empIds.length === 0) {
      return {
        today: todayStr,
        month,
        year,
        kpis: { totalEmp: 0, presentToday: 0, notMarked: 0, pendingReq: 0, balanceDue: 0 },
        recentRequests: [],
      }
    }

    let empCountQ = applyAdminCompanyEq(
      db.from('employees').select('*', { count: 'exact', head: true }).eq('is_active', true),
      admin,
    )
    if (scope.filterIds?.length === 1) empCountQ = empCountQ.eq('warehouse_id', scope.filterIds[0])
    else if (scope.filterIds && scope.filterIds.length > 1) empCountQ = empCountQ.in('warehouse_id', scope.filterIds)

    let todayAttQ = db.from('attendance_records').select('employee_id, status').eq('date', todayStr).in('employee_id', empIds)

    let pendingQ = db.from('attendance_requests').select('*, employees!inner(id, warehouse_id)', { count: 'exact', head: true }).eq('status', 'pending')
    if (scope.filterIds?.length === 1) pendingQ = pendingQ.eq('employees.warehouse_id', scope.filterIds[0])
    else if (scope.filterIds && scope.filterIds.length > 1) pendingQ = pendingQ.in('employees.warehouse_id', scope.filterIds)

    let recentQ = db.from('attendance_requests')
      .select('id, request_type, status, date_from, date_to, created_at, employees!inner(name, emp_code, warehouse_id)')
      .eq('status', 'pending')
      .order('created_at', { ascending: false })
      .limit(5)
    if (scope.filterIds?.length === 1) recentQ = recentQ.eq('employees.warehouse_id', scope.filterIds[0])
    else if (scope.filterIds && scope.filterIds.length > 1) recentQ = recentQ.in('employees.warehouse_id', scope.filterIds)

    const salarySummariesPromise = Promise.all(
      empIds.map((id: string) => computeEmployeeSalary({ employeeId: id, month, year })),
    )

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
  })
}