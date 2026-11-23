# Spike: auth and data access without Supabase

Local proof for the VPS migration (step "wapy 1"): Better Auth replaces
Supabase Auth, and PostgREST replaces Supabase's REST layer so the existing
supabase-js `.from()` calls keep working against a plain Postgres 17.

## Run

```sh
npm install
npm run db:up    # Postgres 17 on :54329, PostgREST on :3001
npm test         # end-to-end checks, prints PASS/FAIL per check
npm run db:down  # removes containers and data
```

## What the checks prove

| Check | Replaces |
| --- | --- |
| Import keeps user ids and `$2a$10$` bcrypt hashes; re-running is a no-op | `auth.users` |
| Imported user signs in with the Supabase password; wrong password fails | `signInWithPassword` |
| Sign up sends a verification link; sign in is blocked until verified | `signUp` + `verifyOtp` (token_hash link) |
| Password reset by email, then sign in with the new password | `resetPasswordForEmail` + `updateUser` |
| Google sign-in builds the redirect to accounts.google.com | Google provider (mangui, trazio) |
| OAuth 2.1 authorization-server metadata is served | Supabase OAuth server for the trazio MCP |
| supabase-js against PostgREST: RLS with `auth.uid()`, anon reads, `service_role` bypass, embedded selects | `createServerClient`, `createAdminClient`, `createAnonClient` |

## Importing the real users

`import-users.ts` reads `SOURCE_USERS_TABLE` (`auth.users` on Supabase) from
`SOURCE_DATABASE_URL` and writes Better Auth's `auth."user"` and
`auth.account` rows in `DATABASE_URL`. The local stand-in
(`db/04-supabase-source.sql`) builds the same hash format with pgcrypto, so
no real hash leaves Supabase during the spike.

## Not proven here

- Google end to end: needs a real OAuth client and the final domain.
- The MCP OAuth flow with the claude.ai connector (authorize, consent, token):
  verify when migrating trazio.
