// Copies Supabase Auth users into Better Auth's tables, keeping ids and
// bcrypt hashes, so every user signs in with their current password.
//
//   SOURCE_DATABASE_URL  Supabase connection string (read-only use)
//   SOURCE_USERS_TABLE   auth.users on Supabase; supabase_src.users locally
//   DATABASE_URL         target Postgres (VPS)
//
// Idempotent: re-running skips users that already exist.
import { Pool } from 'pg';
import { DATABASE_URL } from './auth.ts';

const sourceUrl = process.env.SOURCE_DATABASE_URL ?? DATABASE_URL;
const sourceTable = process.env.SOURCE_USERS_TABLE ?? 'supabase_src.users';
if (!/^[a-z_]+\.[a-z_]+$/.test(sourceTable)) throw new Error(`Invalid SOURCE_USERS_TABLE: ${sourceTable}`);

export async function importUsers() {
  const source = new Pool({ connectionString: sourceUrl });
  const target = new Pool({ connectionString: DATABASE_URL });
  try {
    const { rows } = await source.query(
      `SELECT id, email, encrypted_password, email_confirmed_at, raw_user_meta_data, created_at, updated_at
         FROM ${sourceTable} ORDER BY created_at`,
    );
    const client = await target.connect();
    let imported = 0;
    try {
      await client.query('BEGIN');
      for (const u of rows) {
        const name = u.raw_user_meta_data?.name ?? u.raw_user_meta_data?.full_name ?? u.email.split('@')[0];
        const res = await client.query(
          `INSERT INTO auth."user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
           VALUES ($1, $2, lower($3), $4, $5, $6) ON CONFLICT (id) DO NOTHING`,
          [u.id, name, u.email, u.email_confirmed_at !== null, u.created_at, u.updated_at],
        );
        if (res.rowCount === 0) continue;
        if (u.encrypted_password) {
          await client.query(
            `INSERT INTO auth.account (id, "accountId", "providerId", "userId", password, "createdAt", "updatedAt")
             VALUES (gen_random_uuid(), $1::text, 'credential', $1::uuid, $2, $3, $4)`,
            [u.id, u.encrypted_password, u.created_at, u.updated_at],
          );
        }
        imported++;
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
    return { found: rows.length, imported };
  } finally {
    await source.end();
    await target.end();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  importUsers().then((r) => console.log(`Users found: ${r.found}, imported: ${r.imported}`));
}
