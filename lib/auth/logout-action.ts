'use server';

import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { auth } from './better-auth';

/**
 * Server Action invoked via <form action={logoutAction}>.
 *
 * Replaces the prior /api/auth/logout route handler, which received GET
 * requests from some browser paths and returned HTTP 405. Server actions
 * are POST-only by design (React handles dispatch) and integrate
 * naturally with redirect().
 */
export async function logoutAction() {
  await auth.api.signOut({ headers: await headers() });
  redirect('/');
}
