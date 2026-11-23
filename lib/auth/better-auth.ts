import { betterAuth } from 'better-auth';
import { nextCookies } from 'better-auth/next-js';
import { hashPassword, verifyPassword } from 'better-auth/crypto';
import bcrypt from 'bcryptjs';
import { Pool } from 'pg';
import { APIError } from 'better-auth/api';
import { validateWhitelistSignup } from './validation';
import { sendConfirmSignupEmail, sendPasswordResetEmail } from '@/lib/email';

/**
 * Better Auth replaces Supabase Auth.
 *
 * Its tables live in the `auth` schema and the user table keeps Supabase's
 * name (`auth.users`) and uuid ids, so the FK from public.users and the
 * `handle_new_user` trigger keep working unchanged. Users imported from
 * Supabase keep their bcrypt hash; new passwords use Better Auth's scrypt.
 */
const databaseUrl = process.env.DATABASE_URL;

/**
 * Sends an auth email without awaiting it (avoids timing leaks). Without
 * RESEND_API_KEY (local copy) the link is logged instead of emailed.
 */
function deliver(
  to: string,
  url: string,
  send: (args: { to: string; url: string }) => Promise<unknown>,
) {
  if (!process.env.RESEND_API_KEY) {
    console.info(`[auth email] to=${to} url=${url}`);
    return;
  }
  void send({ to, url }).catch((err) => console.error("[auth email] send failed", err));
}

export const auth = betterAuth({
  baseURL: process.env.BETTER_AUTH_URL ?? process.env.NEXT_PUBLIC_APP_URL,
  secret: process.env.BETTER_AUTH_SECRET,
  database: new Pool({ connectionString: databaseUrl, options: '-c search_path=auth' }),
  user: { modelName: 'users' },
  advanced: {
    database: { generateId: 'uuid' },
  },
  emailAndPassword: {
    enabled: true,
    requireEmailVerification: true,
    // A reset link proves control of the inbox: drop every other session.
    revokeSessionsOnPasswordReset: true,
    password: {
      hash: (password) => hashPassword(password),
      verify: ({ hash, password }) =>
        hash.startsWith('$2') ? bcrypt.compare(password, hash) : verifyPassword({ hash, password }),
    },
    sendResetPassword: async ({ user, url }) => {
      deliver(user.email, url, sendPasswordResetEmail);
    },
  },
  emailVerification: {
    sendOnSignUp: true,
    // An unverified user trying to sign in gets the link again.
    sendOnSignIn: true,
    autoSignInAfterVerification: true,
    sendVerificationEmail: async ({ user, url }) => {
      deliver(user.email, url, sendConfirmSignupEmail);
    },
  },
  databaseHooks: {
    user: {
      create: {
        // wapy is invite-only. signupAction validates first, but
        // /api/auth/sign-up/email is public, so the rule lives here too.
        before: async (user) => {
          const result = await validateWhitelistSignup({ email: user.email });
          if ('error' in result) {
            throw new APIError('FORBIDDEN', { code: 'NOT_INVITED', message: 'This email is not invited.' });
          }
        },
      },
    },
  },
  plugins: [nextCookies()],
});

export type AuthUser = { id: string; email: string };
