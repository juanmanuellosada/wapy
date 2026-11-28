import { createHmac } from 'node:crypto';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { Database } from './types';
import { createS3Storage, type S3Storage } from '@/lib/storage/s3';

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
 * `.storage` is S3 (RustFS on the VPS), with the same buckets, paths and
 * `{ data, error }` results the code used with Supabase Storage. It throws
 * when the S3_* env vars are missing, so a local copy never touches real files.
 */
export function createAdminClient(): AdminClient {
  const client = postgrestClient(signPostgrestToken({ role: 'service_role' }));
  let storage: S3Storage | undefined;
  Object.defineProperty(client, 'storage', { get: () => (storage ??= createS3Storage()) });
  return client as unknown as AdminClient;
}

export type AdminClient = Omit<SupabaseClient<Database>, 'storage'> & { storage: S3Storage };
