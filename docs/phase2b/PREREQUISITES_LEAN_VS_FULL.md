# Prerequisites: lean fixture vs full v1 + migrations

Keep lean **distinct** for P1-C17; do not weaken full baseline.

| Prerequisite | Full (`v1.sql` + v7 + v7b) | Lean (`01-legacy-baseline.sql`) | Provider |
|--------------|------------------------------|----------------------------------|----------|
| `attendance_records.notes`, `ot_hours` | Yes | No | v1 |
| `attendance_requests` review fields | Yes | No | v1 |
| `monthly_salary.is_finalized` | Yes | Yes | both |
| `UNIQUE(employee_id, date)` | Yes | Yes | both |
| `company_id` on tenant tables | Yes | After v7 only | v7 |
| Per-company attendance codes | Yes | After v7b | v7b |
| `employee_type_overrides` FK → settings(code) | Yes | **No FK** | v1 only |
| `revision`, trigger, `save_attendance_day_v1` | After 1C draft | No | `attendance-register.review.sql` |
| `review_attendance_request_v1` | After 1D draft | No | `request-review.review.sql` |
| `service_role` grant on RPCs | After 1C/1D | Stub in `00-bootstrap-auth-stub.sql` | bootstrap + review SQL |

1C `ADD COLUMN revision` applies to existing `attendance_records`; lean rows gain revision only after 1C on a DB that already ran v7 backfill.

Negative cases: lean + v7 without 1C → RPC missing / trigger missing (503 path in app). Full without FK proposal → v7b failure.