'use server';

import { headers } from 'next/headers';
import { APIError } from 'better-auth/api';
import { auth } from './better-auth';
import { createAdminClient } from '@/lib/supabase/server';
import { validateWhitelistSignup } from './validation';
import { signupSchema, loginSchema, forgotPasswordSchema, resetPasswordSchema } from './schemas';

const APP_URL = process.env.NEXT_PUBLIC_APP_URL ?? 'http://localhost:3000';

/** Same-site relative path only: rejects `//host` and `/\\host` (open redirect). */
function isSafeRelativePath(path: string | undefined): path is string {
  return !!path && path.startsWith('/') && !path.startsWith('//') && !path.includes('\\');
}

async function getOwnerDestination(userId: string, redirectTo?: string): Promise<string> {
  // Check if owner has a published store → go to /dashboard
  const admin = createAdminClient();
  const { data: store } = await admin
    .from('stores')
    .select('status')
    .eq('owner_id', userId)
    .maybeSingle();

  const hasPublished = store?.status === 'published' || store?.status === 'paused';
  const defaultDest = hasPublished ? '/dashboard' : '/onboarding';

  if (isSafeRelativePath(redirectTo) && !redirectTo.startsWith('/admin')) {
    return redirectTo;
  }
  return defaultDest;
}

function getRoleDestination(role: string, redirectTo?: string): string {
  // Honor an explicit redirect param only for paths that make sense per role
  if (isSafeRelativePath(redirectTo)) {
    // Owners must not be redirected to /admin
    if (role === 'superadmin') return redirectTo;
    if (!redirectTo.startsWith('/admin')) return redirectTo;
  }
  return role === 'superadmin' ? '/admin' : '/onboarding';
}

// ---------------------------------------------------------------------------
// Signup
// ---------------------------------------------------------------------------

type SignupState = { error?: string; redirect?: string } | null;

export async function signupAction(
  _prev: SignupState,
  formData: FormData
): Promise<SignupState> {
  const raw = Object.fromEntries(formData.entries());
  const parsed = signupSchema.safeParse(raw);

  if (!parsed.success) {
    const firstError = parsed.error.issues[0];
    return { error: firstError.message };
  }

  const { email, password, token } = parsed.data;

  const validation = await validateWhitelistSignup({ email, token });

  if ('error' in validation) {
    const messages: Record<string, string> = {
      not_whitelisted: 'Este mail no está invitado. Pedí un invite al admin de tu tienda.',
      expired: 'Tu invite venció. Pedile al admin que te re-envíe.',
      already_registered: 'Ya existe una cuenta con este mail. ¿Querés iniciar sesión?',
      invalid_token: 'El link de invite es inválido. Pedí uno nuevo al admin.',
    };
    return { error: messages[validation.error] ?? 'No podemos crear tu cuenta con este mail.' };
  }

  // Better Auth creates the user (the on_auth_user_created trigger adds the
  // public.users row) and emails the verification link. The account cannot
  // sign in until the link is opened; then it lands on its role destination.
  try {
    await auth.api.signUpEmail({
      body: {
        email,
        password,
        name: email.split('@')[0],
        callbackURL: getRoleDestination(validation.grant_role),
      },
      headers: await headers(),
    });
  } catch (err) {
    if (err instanceof APIError && (err.body?.code === 'USER_ALREADY_EXISTS' || err.body?.code === 'USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL')) {
      return { error: 'Ya existe una cuenta con este email. Iniciá sesión.' };
    }
    return { error: 'Hubo un error al crear tu cuenta. Intentá de nuevo.' };
  }

  // Mark as registered in whitelist using admin client
  const admin = createAdminClient();
  await admin
    .from('whitelist')
    .update({ registered_at: new Date().toISOString() })
    .eq('email', email.toLowerCase());

  return { redirect: getRoleDestination(validation.grant_role) };
}

// ---------------------------------------------------------------------------
// Login
// ---------------------------------------------------------------------------

type LoginState = { error?: string; redirect?: string } | null;

export async function loginAction(
  _prev: LoginState,
  formData: FormData
): Promise<LoginState> {
  const raw = Object.fromEntries(formData.entries());
  const parsed = loginSchema.safeParse(raw);

  if (!parsed.success) {
    const firstError = parsed.error.issues[0];
    return { error: firstError.message };
  }

  const { email, password } = parsed.data;
  const redirectTo = (formData.get('redirectTo') as string | null) ?? '';

  let data: { user: { id: string } };
  try {
    // nextCookies() sets the session cookie on this server action's response.
    data = await auth.api.signInEmail({ body: { email, password }, headers: await headers() });
  } catch (err) {
    if (err instanceof APIError && err.body?.code === 'EMAIL_NOT_VERIFIED') {
      return { error: 'Todavía no confirmaste tu mail. Te reenviamos el link de confirmación.' };
    }
    return { error: 'Mail o contraseña incorrectos.' };
  }

  // Fetch role from public.users
  const admin = createAdminClient();
  const { data: userRow } = await admin
    .from('users')
    .select('role')
    .eq('id', data.user.id)
    .single();

  const role = userRow?.role ?? 'owner';

  let destination: string;
  if (role === 'superadmin') {
    destination = getRoleDestination(role, redirectTo);
  } else {
    destination = await getOwnerDestination(data.user.id, redirectTo);
  }
  return { redirect: destination };
}

// ---------------------------------------------------------------------------
// Forgot password
// ---------------------------------------------------------------------------

type ForgotPasswordState = { sent?: boolean; error?: string } | null;

export async function forgotPasswordAction(
  _prev: ForgotPasswordState,
  formData: FormData
): Promise<ForgotPasswordState> {
  const raw = Object.fromEntries(formData.entries());
  const parsed = forgotPasswordSchema.safeParse(raw);

  if (!parsed.success) {
    return { error: parsed.error.issues[0].message };
  }

  const { email } = parsed.data;
  // Better Auth answers the same whether or not the email exists, so this
  // does not reveal accounts. The link lands on /reset-password?token=...
  try {
    await auth.api.requestPasswordReset({ body: { email, redirectTo: `${APP_URL}/reset-password` } });
  } catch {
    // Ignored on purpose: same response for every email.
  }

  return { sent: true };
}

// ---------------------------------------------------------------------------
// Reset password
// ---------------------------------------------------------------------------

type ResetPasswordState = { error?: string; redirect?: string } | null;

export async function resetPasswordAction(
  _prev: ResetPasswordState,
  formData: FormData
): Promise<ResetPasswordState> {
  const raw = Object.fromEntries(formData.entries());
  const parsed = resetPasswordSchema.safeParse(raw);

  if (!parsed.success) {
    return { error: parsed.error.issues[0].message };
  }

  const { password } = parsed.data;
  const token = (formData.get('token') as string | null) ?? '';
  if (!token) {
    return { error: 'No pudimos actualizar tu contraseña. El link puede haber expirado.' };
  }

  // The reset token identifies the user; read it before it is consumed.
  const userId = await userIdForResetToken(token);
  try {
    await auth.api.resetPassword({ body: { token, newPassword: password } });
  } catch {
    return { error: 'No pudimos actualizar tu contraseña. El link puede haber expirado.' };
  }
  if (!userId) return { redirect: '/login' };
  const data = { user: { id: userId } };

  // Fetch role to redirect correctly
  const admin = createAdminClient();
  const { data: userRow } = await admin
    .from('users')
    .select('role')
    .eq('id', data.user.id)
    .single();

  const role = userRow?.role ?? 'owner';
  return { redirect: getRoleDestination(role) };
}

async function userIdForResetToken(token: string): Promise<string | null> {
  const ctx = await auth.$context;
  const row = await ctx.internalAdapter.findVerificationValue(`reset-password:${token}`);
  return row?.value ?? null;
}
