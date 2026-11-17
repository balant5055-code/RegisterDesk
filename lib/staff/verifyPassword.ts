// RD-STAFF-SEC-02 M1 — server-side proof of the CURRENT password before a staff operator may set a new one.
//
// The Admin SDK cannot check a password, so this asks Firebase Auth itself: the Identity Toolkit
// `accounts:signInWithPassword` endpoint (the Auth EMULATOR's when FIREBASE_AUTH_EMULATOR_HOST is set — the same
// switch the Admin SDK uses). A correct password returns the account's uid, which must be the CALLER's own; a
// wrong one is refused by Firebase, with its own brute-force throttling. The session this mints is discarded:
// the caller revokes every session right after the change.
//
// Nothing here logs, stores or returns the password; failures are reported as codes only.

export type CurrentPasswordCheck =
  | { ok: true }
  | { ok: false; status: 400 | 403 | 429 | 503; code: 'CURRENT_PASSWORD_INVALID' | 'TOO_MANY_ATTEMPTS' | 'VERIFY_UNAVAILABLE' | 'ACCOUNT_MISMATCH' }

type Fetcher = (url: string, init: { method: 'POST'; headers: Record<string, string>; body: string }) =>
  Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>

function signInEndpoint(): string {
  const key = process.env.NEXT_PUBLIC_FIREBASE_API_KEY ?? ''
  const emulator = process.env.FIREBASE_AUTH_EMULATOR_HOST
  const base = emulator ? `http://${emulator}/identitytoolkit.googleapis.com` : 'https://identitytoolkit.googleapis.com'
  return `${base}/v1/accounts:signInWithPassword?key=${encodeURIComponent(key)}`
}

/** Firebase error messages that mean "this password is not that account's password". */
const WRONG_PASSWORD = new Set(['INVALID_PASSWORD', 'INVALID_LOGIN_CREDENTIALS', 'EMAIL_NOT_FOUND', 'USER_DISABLED'])

export async function verifyCurrentPassword(
  args: { uid: string; email: string; currentPassword: string },
  fetcher: Fetcher = fetch as unknown as Fetcher,
): Promise<CurrentPasswordCheck> {
  if (!args.currentPassword) return { ok: false, status: 400, code: 'CURRENT_PASSWORD_INVALID' }
  let res: Awaited<ReturnType<Fetcher>>
  try {
    res = await fetcher(signInEndpoint(), {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({ email: args.email, password: args.currentPassword, returnSecureToken: true }),
    })
  } catch {
    return { ok: false, status: 503, code: 'VERIFY_UNAVAILABLE' }
  }
  const body = await res.json().catch(() => null) as { localId?: unknown; error?: { message?: unknown } } | null
  if (res.ok) {
    // The password opened SOME account — it must be this caller's own.
    return body?.localId === args.uid ? { ok: true } : { ok: false, status: 403, code: 'ACCOUNT_MISMATCH' }
  }
  const message = typeof body?.error?.message === 'string' ? body.error.message.split(' ')[0].split(':')[0] : ''
  if (message === 'TOO_MANY_ATTEMPTS_TRY_LATER') return { ok: false, status: 429, code: 'TOO_MANY_ATTEMPTS' }
  if (WRONG_PASSWORD.has(message)) return { ok: false, status: 403, code: 'CURRENT_PASSWORD_INVALID' }
  return { ok: false, status: 503, code: 'VERIFY_UNAVAILABLE' }
}
