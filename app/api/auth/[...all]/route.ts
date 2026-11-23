import { toNextJsHandler } from 'better-auth/next-js';
import { auth } from '@/lib/auth/better-auth';

// Better Auth endpoints: email verification and password reset links land here.
export const { GET, POST } = toNextJsHandler(auth);
