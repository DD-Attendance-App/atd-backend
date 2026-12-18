-- Run AFTER v7b (company_id + code unique). Clone HQ attendance codes to BLR + Abs companies.

BEGIN;

INSERT INTO attendance_settings (
  code, label, color, text_color, calc_type, fixed_amount, sort_order,
  is_active, is_system, multiplier, company_id
)
SELECT
  s.code, s.label, s.color, s.text_color, s.calc_type, s.fixed_amount, s.sort_order,
  s.is_active, s.is_system, s.multiplier, c.id
FROM attendance_settings s
CROSS JOIN companies c
WHERE s.company_id = 'a1000001-0001-4001-8001-000000000003'::uuid
  AND c.slug IN ('divine-digital-world', 'abs-sghs')
  AND NOT EXISTS (
    SELECT 1 FROM attendance_settings x
    WHERE x.company_id = c.id AND x.code = s.code
  );

COMMIT;