import { createHmac } from 'node:crypto';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { Database } from './types';

/**
 * Data access goes through PostgREST on our own Postgres (no Supabase).
 * supabase-js keeps working unchanged for .from() / .rpc(): only the URL and
 * the token change. The app signs a short-lived HS256 JWT per client:
 *   - role picks the Postgres role (anon, authenticated, service_role),
 *     which PostgREST applies with SET LOCAL ROLE, so RLS applies;
 *   - sub feeds auth.uid() in the RLS policies (request.jwt.claims).
 */
type Claims = { role: 'anon' | 'authenticated' | 'service_role'; sub?: string };

const TOKEN_TTL_SECONDS = 60 * 60;

function postgrestConfig() {
  const url = process.env.POSTGREST_URL;
  const secret = process.env.POSTGREST_JWT_SECRET;
  if (!url) throw new Error('Missing env var: POSTGREST_URL');
  if (!secret) throw new Error('Missing env var: POSTGREST_JWT_SECRET');
  return { url, secret };
}

function base64url(value: string | Buffer): string {
  return Buffer.from(value).toString('base64url');
}

export function signPostgrestToken(claims: Claims, now = Math.floor(Date.now() / 1000)): string {
  const { secret } = postgrestConfig();
  const header = base64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = base64url(JSON.stringify({ ...claims, iat: now, exp: now + TOKEN_TTL_SECONDS }));
  const signature = createHmac('sha256', secret).update(`${header}.${payload}`).digest('base64url');
  return `${header}.${payload}.${signature}`;
}

export function postgrestClient(token: string): SupabaseClient<Database> {
  const { url } = postgrestConfig();
  return createClient<Database>(url, token, {
    auth: { autoRefreshToken: false, persistSession: false },
    // PostgREST serves at "/", while supabase-js prefixes "/rest/v1".
    global: { fetch: (input, init) => fetch(String(input).replace('/rest/v1/', '/'), init) },
  });
}

/** Client for public, signed-out reads (storefront). RLS applies as anon. */
export function createAnonClient(): SupabaseClient<Database> {
  return postgrestClient(signPostgrestToken({ role: 'anon' }));
}

/**
 * Admin client for privileged server-side operations. Runs as service_role,
 * which bypasses RLS and is the role the billing/payment triggers allow to
 * write protected columns.
 *
 * Storage still lives in Supabase until it moves to the VPS: `.storage` goes
 * to Supabase Storage when NEXT_PUBLIC_SUPABASE_URL and
 * SUPABASE_SERVICE_ROLE_KEY are set, and fails otherwise, so a local copy
 * never touches production files.
 */
export function createAdminClient(): SupabaseClient<Database> {
  const client = postgrestClient(signPostgrestToken({ role: 'service_role' }));
  Object.defineProperty(client, 'storage', { get: supabaseStorage });
  return client;
}

function supabaseStorage(): SupabaseClient['storage'] {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !serviceKey) {
    throw new Error('Supabase Storage is not configured (NEXT_PUBLIC_SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY).');
  }
  return createClient(url, serviceKey, { auth: { autoRefreshToken: false, persistSession: false } }).storage;
}
