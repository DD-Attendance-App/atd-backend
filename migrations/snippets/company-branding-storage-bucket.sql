-- Optional (Supabase): private bucket for company logos used on payslips.
-- Apply manually after v13 when storage schema exists.

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES ('company-branding', 'company-branding', false, 524288,
  ARRAY['image/png','image/jpeg','image/webp'])
ON CONFLICT (id) DO UPDATE SET public = false, file_size_limit = EXCLUDED.file_size_limit;