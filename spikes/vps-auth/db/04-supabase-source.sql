-- Stand-in for Supabase's auth.users, so the import runs end to end without
-- copying real password hashes to this machine. pgcrypto's crypt() with
-- gen_salt('bf', 10) produces the same "$2a$10$" bcrypt format GoTrue stores
-- (verified on the wapy project: 11/11 users are $2a$10$, length 60).
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE SCHEMA supabase_src;
CREATE TABLE supabase_src.users (
  id uuid PRIMARY KEY,
  email text NOT NULL,
  encrypted_password text,
  email_confirmed_at timestamptz,
  raw_user_meta_data jsonb DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO supabase_src.users (id, email, encrypted_password, email_confirmed_at, created_at) VALUES
  ('5b1d6a3e-8f0c-4b4e-9a51-6f2a1c9d0e01', 'owner@example.com',
   crypt('Clave-de-Supabase-2026', gen_salt('bf', 10)), now() - interval '90 days', now() - interval '120 days');
CREATE TABLE supabase_src.stores (owner_id uuid, name text, published boolean);
INSERT INTO supabase_src.stores VALUES
  ('5b1d6a3e-8f0c-4b4e-9a51-6f2a1c9d0e01', 'Tienda del dueño importado', true);
