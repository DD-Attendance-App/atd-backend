-- Required owner and an actual override to carry through the migration.
INSERT INTO auth.users(id,email) VALUES ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa','owner@example.invalid');
INSERT INTO public.user_profiles(id,role) VALUES ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa','admin');
INSERT INTO public.employees(id,name,emp_code,joining_date,monthly_salary,warehouse_id)
  SELECT 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee','Synthetic legacy employee','LEGACY-T',DATE '2020-01-01',26000,id
    FROM public.warehouses WHERE code='HQ';
INSERT INTO public.employee_type_overrides(employee_id,type_code,override_amount,override_multiplier)
  VALUES ('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee','OT',321,1.25);
