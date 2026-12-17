import type { FastifyPluginAsync } from 'fastify'
import { getDb } from '../db/supabase.js'
import { applyAdminCompanyEq, resolveWarehouseFilter } from '../lib/warehouse-scope.js'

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
    let empIds: string[] | null = null
    if (scope.filterIds || admin.company_id) {
      let eq = applyAdminCompanyEq(db.from('employees').select('id').eq('is_active', true), admin)
      if (scope.filterIds?.length === 1) eq = eq.eq('warehouse_id', scope.filterIds[0])
      else if (scope.filterIds && scope.filterIds.length > 1) eq = eq.in('warehouse_id', scope.filterIds)
      const { data: emps, error } = await eq
      if (error) {
        if (/column .*company_id/i.test(error.message)) {
          let fb = db.from('employees').select('id').eq('is_active', true)
          if (scope.filterIds?.length === 1) fb = fb.eq('warehouse_id', scope.filterIds[0])
          else if (scope.filterIds && scope.filterIds.length > 1) fb = fb.in('warehouse_id', scope.filterIds)
          const retry = await fb
          if (retry.error) return reply.code(500).send({ error: retry.error.message })
          empIds = (retry.data ?? []).map((e: { id: string }) => e.id)
        } else {
          return reply.code(500).send({ error: error.message })
        }
      } else {
        empIds = (emps ?? []).map((e: { id: string }) => e.id)
      }
    }

    let empCountQ = applyAdminCompanyEq(
      db.from('employees').select('*', { count: 'exact', head: true }).eq('is_active', true),
      admin,
    )
    if (scope.filterIds?.length === 1) empCountQ = empCountQ.eq('warehouse_id', scope.filterIds[0])
    else if (scope.filterIds && scope.filterIds.length > 1) empCountQ = empCountQ.in('warehouse_id', scope.filterIds)

    let todayAttQ = db.from('attendance_records').select('employee_id, status').eq('date', todayStr)
    if (empIds) {
      if (empIds.length === 0) {
        return {
          today: todayStr, month, year,
          kpis: { totalEmp: 0, presentToday: 0, notMarked: 0, pendingReq: 0, balanceDue: 0 },
          recentRequests: [],
        }
      }
      todayAttQ = todayAttQ.in('employee_id', empIds)
    }

    let pendingQ = db.from('attendance_requests').select('*, employees!inner(id, warehouse_id)', { count: 'exact', head: true }).eq('status', 'pending')
    if (scope.filterIds?.length === 1) pendingQ = pendingQ.eq('employees.warehouse_id', scope.filterIds[0])
    else if (scope.filterIds && scope.filterIds.length > 1) pendingQ = pendingQ.in('employees.warehouse_id', scope.filterIds)

    let unpaidQ = db.from('monthly_salary').select('balance_amount, employee_id').eq('month', month).eq('year', year).gt('balance_amount', 0)
    if (empIds) unpaidQ = unpaidQ.in('employee_id', empIds)

    let recentQ = db.from('attendance_requests')
      .select('id, request_type, status, date_from, date_to, created_at, employees!inner(name, emp_code, warehouse_id)')
      .eq('status', 'pending')
      .order('created_at', { ascending: false })
      .limit(5)
    if (scope.filterIds?.length === 1) recentQ = recentQ.eq('employees.warehouse_id', scope.filterIds[0])
    else if (scope.filterIds && scope.filterIds.length > 1) recentQ = recentQ.in('employees.warehouse_id', scope.filterIds)

    const [
      { count: totalEmp },
      { data: todayAtt },
      { count: pendingReq },
      { data: unpaidSalary },
      { data: recentRequests },
    ] = await Promise.all([empCountQ, todayAttQ, pendingQ, unpaidQ, recentQ])

    const presentToday = (todayAtt ?? []).filter(r =>
      ['P', '2P', 'OT', '2OT'].includes(r.status),
    ).length
    const markedToday = todayAtt?.length ?? 0
    const notMarked = Math.max(0, (totalEmp ?? 0) - markedToday)
    const totalBalance = (unpaidSalary ?? []).reduce((s, r) => s + Number(r.balance_amount ?? 0), 0)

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
