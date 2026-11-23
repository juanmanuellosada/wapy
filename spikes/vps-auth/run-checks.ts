// End-to-end checks for the spike. Run against a fresh `npm run db:up`.
// Each check prints PASS/FAIL; the process exits non-zero on any failure.
import { createClient } from '@supabase/supabase-js';
import { SignJWT } from 'jose';
import { auth, outbox, pool } from './auth.ts';
import { importUsers } from './import-users.ts';

const POSTGREST_URL = 'http://localhost:3001';
const POSTGREST_SECRET = new TextEncoder().encode('spike-only-postgrest-jwt-secret-0123456789');
const IMPORTED = { id: '5b1d6a3e-8f0c-4b4e-9a51-6f2a1c9d0e01', email: 'owner@example.com', password: 'Clave-de-Supabase-2026' };

let failures = 0;
async function check(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    console.log(`PASS ${name}`);
  } catch (err) {
    failures++;
    console.log(`FAIL ${name}: ${(err as Error).message}`);
  }
}
function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
async function rejects(p: Promise<unknown>, msg: string) {
  try {
    await p;
  } catch {
    return;
  }
  throw new Error(msg);
}

// The app mints a short-lived PostgREST token from the Better Auth session,
// server-side. role decides the Postgres role; sub feeds auth.uid().
function postgrestToken(claims: { role: 'authenticated' | 'service_role'; sub?: string }) {
  return new SignJWT(claims).setProtectedHeader({ alg: 'HS256' }).setExpirationTime('5m').sign(POSTGREST_SECRET);
}

// supabase-js unchanged: only the URL changes. PostgREST serves at "/", so the
// "/rest/v1" prefix is stripped here (a reverse proxy does it in production).
function dataClient(token: string) {
  return createClient(POSTGREST_URL, token, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: (input, init) => fetch(String(input).replace('/rest/v1', ''), init) },
  });
}

await check('import keeps id and the Supabase bcrypt hash', async () => {
  const r = await importUsers();
  assert(r.imported === 1, `expected 1 imported, got ${r.imported}`);
  const { rows } = await pool.query(`SELECT a.password FROM auth.account a WHERE a."userId" = $1`, [IMPORTED.id]);
  assert(rows[0]?.password.startsWith('$2a$10$'), 'hash was not copied verbatim');
  const again = await importUsers();
  assert(again.imported === 0, 're-running the import must be a no-op');
  // The data dump brings public.users and stores along with the same ids.
  await pool.query(`INSERT INTO public.users (id, email) VALUES ($1, $2)`, [IMPORTED.id, IMPORTED.email]);
  await pool.query(`INSERT INTO public.stores (owner_id, name, published) SELECT owner_id, name, published FROM supabase_src.stores`);
});

let importedSessionUserId = '';
await check('imported user signs in with their Supabase password', async () => {
  const res = await auth.api.signInEmail({ body: { email: IMPORTED.email, password: IMPORTED.password } });
  assert(res.token, 'no session token');
  assert(res.user.id === IMPORTED.id, `user id changed: ${res.user.id}`);
  importedSessionUserId = res.user.id;
});

await check('imported user is rejected with a wrong password', async () => {
  await rejects(auth.api.signInEmail({ body: { email: IMPORTED.email, password: 'wrong-password' } }), 'wrong password accepted');
});

const NEW = { email: 'new-owner@example.com', password: 'Una-clave-nueva-2026', name: 'Nuevo' };
await check('sign up requires email verification before sign in (replaces verifyOtp)', async () => {
  await auth.api.signUpEmail({ body: NEW });
  await rejects(auth.api.signInEmail({ body: { email: NEW.email, password: NEW.password } }), 'unverified user signed in');
  const mail = outbox.find((m) => m.to === NEW.email && m.kind === 'verify-email');
  assert(mail, 'no verification email sent');
  await auth.api.verifyEmail({ query: { token: mail.token } });
  const res = await auth.api.signInEmail({ body: { email: NEW.email, password: NEW.password } });
  assert(res.user.emailVerified, 'user not marked verified');
  const { rows } = await pool.query(`SELECT password FROM auth.account WHERE "userId" = $1`, [res.user.id]);
  assert(!rows[0].password.startsWith('$2'), 'new passwords should use the default scrypt hash');
});

await check('password reset by email, then sign in with the new password', async () => {
  await auth.api.requestPasswordReset({ body: { email: IMPORTED.email, redirectTo: '/reset-password' } });
  const mail = outbox.find((m) => m.to === IMPORTED.email && m.kind === 'reset-password');
  assert(mail, 'no reset email sent');
  await auth.api.resetPassword({ body: { token: mail.token, newPassword: 'Clave-reseteada-2026' } });
  await rejects(auth.api.signInEmail({ body: { email: IMPORTED.email, password: IMPORTED.password } }), 'old password still works');
  const res = await auth.api.signInEmail({ body: { email: IMPORTED.email, password: 'Clave-reseteada-2026' } });
  assert(res.user.id === IMPORTED.id, 'reset changed the user');
});

await check('Google sign-in starts an OAuth redirect to accounts.google.com', async () => {
  const res = await auth.api.signInSocial({ body: { provider: 'google', callbackURL: '/dashboard' } });
  assert(res.url && new URL(res.url).hostname === 'accounts.google.com', `unexpected url: ${res.url}`);
});

await check('OAuth 2.1 server for MCP publishes authorization-server metadata', async () => {
  const res = await auth.handler(new Request('http://localhost:3000/api/auth/.well-known/oauth-authorization-server'));
  assert(res.status === 200, `status ${res.status}`);
  const meta = (await res.json()) as Record<string, unknown>;
  assert(meta.authorization_endpoint && meta.token_endpoint, 'metadata without endpoints');
});

await check('PostgREST + supabase-js: RLS with auth.uid() from a Better Auth session', async () => {
  const owner = dataClient(await postgrestToken({ role: 'authenticated', sub: importedSessionUserId }));
  const { data: own, error } = await owner.from('stores').select('name, owner_id');
  assert(!error, error?.message ?? '');
  assert(own.length === 1 && own[0].owner_id === importedSessionUserId, `owner sees ${own.length} stores`);

  const { data: other } = await dataClient(
    await postgrestToken({ role: 'authenticated', sub: '00000000-0000-0000-0000-000000000000' }),
  ).from('stores').select('name');
  assert(other?.length === 0, 'another user sees the store');

  const { data: anon } = await dataClient(await new SignJWT({ role: 'anon' }).setProtectedHeader({ alg: 'HS256' }).sign(POSTGREST_SECRET))
    .from('stores').select('name');
  assert(anon?.length === 1, 'anon cannot read the published store');
});

await check('PostgREST + supabase-js: service_role bypasses RLS (wapy createAdminClient)', async () => {
  const admin = dataClient(await postgrestToken({ role: 'service_role' }));
  const { data, error } = await admin.from('users').select('id, email, stores(name)');
  assert(!error, error?.message ?? '');
  assert(data.length === 1 && data[0].stores.length === 1, 'embedded select failed');
});

await pool.end();
console.log(failures === 0 ? '\nAll checks passed.' : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
