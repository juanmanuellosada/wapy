// Better Auth configuration for the wapy VPS spike.
// Mirrors what wapy needs from Supabase Auth: email + password, email
// verification by link, password reset, imported Supabase bcrypt hashes,
// Google sign-in (for mangui/trazio) and an OAuth 2.1 server for MCP (trazio).
import { betterAuth } from 'better-auth';
import { jwt } from 'better-auth/plugins';
import { hashPassword, verifyPassword } from 'better-auth/crypto';
import { mcp } from '@better-auth/mcp';
import { cimd } from '@better-auth/cimd';
import { fetchClientMetadataResource } from '@better-auth/cimd/node';
import bcrypt from 'bcryptjs';
import { Pool } from 'pg';

export const DATABASE_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:54329/wapy';

// Mail outbox: the real app sends these through SMTP (SES). The spike keeps
// them in memory so the checks can read the link/token.
export const outbox: { to: string; kind: string; url: string; token: string }[] = [];

export const pool = new Pool({ connectionString: DATABASE_URL, options: '-c search_path=auth' });

export const auth = betterAuth({
  baseURL: 'http://localhost:3000',
  secret: process.env.BETTER_AUTH_SECRET ?? 'spike-only-secret-change-me-0123456789abcdef',
  database: pool,
  advanced: {
    // Keep Supabase's uuid ids so every FK to auth.users stays valid.
    database: { generateId: 'uuid' },
  },
  emailAndPassword: {
    enabled: true,
    requireEmailVerification: true,
    password: {
      // Imported Supabase users carry bcrypt ($2a$10$...). New passwords use
      // Better Auth's default scrypt. Both verify through the same function.
      hash: (password) => hashPassword(password),
      verify: ({ hash, password }) =>
        hash.startsWith('$2') ? bcrypt.compare(password, hash) : verifyPassword({ hash, password }),
    },
    sendResetPassword: async ({ user, url, token }) => {
      outbox.push({ to: user.email, kind: 'reset-password', url, token });
    },
  },
  emailVerification: {
    sendOnSignUp: true,
    sendVerificationEmail: async ({ user, url, token }) => {
      outbox.push({ to: user.email, kind: 'verify-email', url, token });
    },
  },
  socialProviders: {
    google: {
      clientId: process.env.GOOGLE_CLIENT_ID ?? 'spike-google-client-id',
      clientSecret: process.env.GOOGLE_CLIENT_SECRET ?? 'spike-google-client-secret',
    },
  },
  account: {
    // Supabase Google users are re-linked to the same row by verified email.
    accountLinking: { enabled: true, trustedProviders: ['google'] },
  },
  plugins: [
    jwt(),
    mcp({
      loginPage: '/sign-in',
      consentPage: '/consent',
      resource: 'https://trazio.example.com/api/mcp',
    }),
    cimd({ fetchClientMetadataResource, metadataProfile: 'mcp-2026-07-28' }),
  ],
});
