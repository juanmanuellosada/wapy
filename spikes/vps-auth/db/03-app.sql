-- Minimal copy of wapy's public schema shape (003_users.sql + stores) to prove
-- that FKs to the auth user table and RLS policies with auth.uid() carry over.
CREATE TABLE public.users (
  id    uuid PRIMARY KEY REFERENCES auth."user"(id) ON DELETE CASCADE,
  email text NOT NULL,
  role  text NOT NULL DEFAULT 'owner'
);
CREATE TABLE public.stores (
  id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id  uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  name      text NOT NULL,
  published boolean NOT NULL DEFAULT false
);
ALTER TABLE public.users  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.stores ENABLE ROW LEVEL SECURITY;

-- Same policy text wapy uses on Supabase.
CREATE POLICY stores_owner_all ON public.stores FOR ALL TO authenticated
  USING (owner_id = auth.uid()) WITH CHECK (owner_id = auth.uid());
CREATE POLICY stores_public_read ON public.stores FOR SELECT TO anon
  USING (published);
CREATE POLICY users_self_read ON public.users FOR SELECT TO authenticated
  USING (id = auth.uid());

GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
GRANT SELECT ON public.stores TO anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.stores, public.users TO authenticated, service_role;
