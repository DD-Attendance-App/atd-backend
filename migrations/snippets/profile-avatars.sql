-- Review-only snippet. Do not apply to production from this agent.
-- Adds private profile photo storage for admin (user_profiles) and employee avatars.

ALTER TABLE public.user_profiles
  ADD COLUMN IF NOT EXISTS avatar_storage_path TEXT;

ALTER TABLE public.employees
  ADD COLUMN IF NOT EXISTS avatar_storage_path TEXT;

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'profile-avatars',
  'profile-avatars',
  false,
  409600,
  ARRAY['image/png', 'image/jpeg', 'image/webp']
)
ON CONFLICT (id) DO NOTHING;

-- Objects are only read/written via the backend service role. No public policies.