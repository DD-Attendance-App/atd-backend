# API contract (v1)

Base URL: `https://api.<domain>` (Oracle) · prefix `/api`

All admin routes: `Authorization: Bearer <supabase_access_token>`  
Employee routes: `Authorization: Bearer <emp_jwt>` unless noted.

## Health

- `GET /health` → `{ ok: true, ts }`

## Auth

- `POST /api/auth/employee/login` `{ emp_code, pin }` → `{ token, employee }`
- `POST /api/auth/employee/logout` (optional client discard)
- `GET  /api/auth/me` → admin profile **or** employee (by token type)

## Admin — Employees

- `GET    /api/admin/employees?warehouse_id=`
- `POST   /api/admin/employees`
- `GET    /api/admin/employees/:id`
- `PATCH  /api/admin/employees/:id`
- `PUT    /api/admin/employees/:id/overrides`

## Admin — Attendance

- `GET  /api/admin/attendance?month=&year=&warehouse_id=`
- `POST /api/admin/attendance/bulk` `{ date, marks: [{ employee_id, status }] }`
- `GET  /api/admin/attendance/settings`
- `POST /api/admin/attendance/settings`
- `PATCH/DELETE /api/admin/attendance/settings/:id`

## Admin — Salary

- `GET  /api/admin/salary?month=&year=&warehouse_id=` → list with calculated payable
- `GET  /api/admin/salary/:empId?month=&year=`
- `POST /api/admin/salary/:empId`  
  body: `{ month, year, extra_work_amount, other_deductions, paid_amount }`

## Admin — Advances

- `GET  /api/admin/advances?employee_id=&month=&year=`
- `POST /api/admin/advances`
- `PATCH/DELETE /api/admin/advances/:id`

## Admin — Requests

- `GET   /api/admin/requests?status=`
- `PATCH /api/admin/requests/:id` `{ status, review_note }`

## Admin — Org / reports

- `GET/POST /api/admin/warehouses`
- `GET/POST /api/admin/team`
- `GET /api/admin/reports/salary.xlsx?month=&year=`

## Employee

- `GET  /api/employee/attendance?month=&year=`
- `GET  /api/employee/salary?month=&year=`
- `GET  /api/employee/requests`
- `POST /api/employee/requests`

## Errors

`{ error: string, code?: string }` · 401 / 403 / 404 / 429 / 500
