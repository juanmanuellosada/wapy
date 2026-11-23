-- Moves the Supabase users (loaded into supabase_auth.users by
-- 20-auth-users.sql) into Better Auth's tables, keeping ids and bcrypt
-- hashes. Then recreates Supabase's signup trigger on the new table.
INSERT INTO auth.users (id, name, email, "emailVerified", "createdAt", "updatedAt")
SELECT id,
       coalesce(raw_user_meta_data->>'name', raw_user_meta_data->>'full_name', split_part(email, '@', 1)),
       lower(email),
       email_confirmed_at IS NOT NULL,
       created_at,
       coalesce(updated_at, created_at)
  FROM supabase_auth.users
 WHERE deleted_at IS NULL;

INSERT INTO auth.account ("accountId", "providerId", "userId", password, "createdAt", "updatedAt")
SELECT id::text, 'credential', id, encrypted_password, created_at, coalesce(updated_at, created_at)
  FROM supabase_auth.users
 WHERE deleted_at IS NULL AND encrypted_password IS NOT NULL AND encrypted_password <> '';

DROP SCHEMA supabase_auth CASCADE;

-- Same trigger Supabase had on auth.users (migration 005): new sign-ups get
-- their public.users row and the whitelist is marked as registered.
CREATE TRIGGER on_auth_user_created
  AFTER INSERT ON auth.users
  FOR EACH ROW EXECUTE FUNCTION public.handle_new_user();
