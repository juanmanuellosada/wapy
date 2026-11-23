import 'server-only';
import { headers } from 'next/headers';
import type { SupabaseClient } from '@supabase/supabase-js';
import { auth, type AuthUser } from '@/lib/auth/better-auth';
import { postgrestClient, signPostgrestToken } from './postgrest';
import type { Database } from './types';

export { createAdminClient, createAnonClient } from './postgrest';

/**
 * The signed-in user from the Better Auth session cookie, or null.
 * Replaces supabase.auth.getUser().
 */
export async function getAuthUser(): Promise<AuthUser | null> {
  const session = await auth.api.getSession({ headers: await headers() });
  return session ? { id: session.user.id, email: session.user.email } : null;
}

/**
 * Client for Server Components, Route Handlers and Server Actions that runs
 * as the signed-in user (RLS applies), or as anon without a session.
 */
export async function createServerClient(): Promise<SupabaseClient<Database>> {
  const user = await getAuthUser();
  return postgrestClient(signPostgrestToken(user ? { role: 'authenticated', sub: user.id } : { role: 'anon' }));
}

