# Salary calculation rules (source of truth)

Working days divisor: **per company** (`companies.salary_working_days`), default **26**.

```
perDay = monthly_salary / salary_working_days

For each attendance status code (from attendance_settings):
  present           → count present; amount 0
  absent            → deduct perDay each
  half              → deduct perDay/2 each
  ot_fixed          → add fixed_amount (or employee override) each; counts as present
  per_day_multiply  → add (multiplier - 1) * perDay each; counts as present
                     (e.g. 2P with multiplier 2 → +1 × perDay = “extra day” pay)
  no_effect         → holiday / week off; no pay change

gross = max(0, monthly_salary - absentDeduction - halfdayDeduction + bonusTotal)

payable = max(0, gross + additional_work - advance_total - other_deductions)

balance  = max(0, payable - paid)
overpaid = max(0, paid - payable)
```

## Additional work

Manual flat ₹ for the month (festival / extra job / “Any Other Add on”).  
Stored on `monthly_salary.extra_work_amount`. Not derived from attendance.

## Advances

Sum of `advance_payments` where `deduct_month` / `deduct_year` match the salary month.

## Workforce hour-based overtime

When workforce overtime payroll mode is not `legacy_status` and an hourly rate is configured, approved overtime hours add `WF_OT_HRS` to the bonus total. On those dates, status-based `ot_fixed` / `per_day_multiply` counts as present so the same day is not paid twice.
