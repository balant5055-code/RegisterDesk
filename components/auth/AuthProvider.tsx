'use client'

// RD-AUTH-01 Phase 1 (M-A): the ONE canonical client-side authentication source.
//
// Every surface that reads the organizer session is wrapped in <AuthProvider>, which owns EXACTLY ONE
// onAuthStateChanged + ONE onIdTokenChanged listener for that surface. Every
// component reads the shared user + token via useAuth() instead of subscribing to
// Firebase independently — eliminating the duplicated listeners/state/token work
// the audit flagged. Behaviour is identical; only the wiring is centralised.
//
// RD-SEO-07 — WHERE it is mounted. Not at the app root any more: mounted there it initialised Firebase
// Auth + Firestore on every public page (marketing, pricing, event pages) that never read a session. It
// is the SAME single provider, now mounted by each surface that needs it, and nowhere else:
//   app/(dashboard)/layout.tsx · app/(admin)/layout.tsx · app/(admin-preview)/layout.tsx  — the apps
//   app/(auth)/layout.tsx · app/(admin-auth)/layout.tsx · app/staff/layout.tsx · app/ops/layout.tsx
//   app/events/[slug]/staff-login/page.tsx                                               — sign-in + gate
//   app/events/[slug]/register/page.tsx (around the form only; the session is OPTIONAL there)
// Every sign-out lands on one of these sign-in pages, so the first-resolution reconcile below still runs
// on the next page load after a sign-out. A surface that calls useAuth() outside these throws (below) —
// tests/unit/seo07AuthIsolation.test.ts walks every page's import graph to keep that impossible.
// Attendee pages use the separate 'rd-attendee' app and mount nothing here.

import { createContext, useContext, useEffect, useState, useCallback } from 'react'
import { onAuthStateChanged, onIdTokenChanged, type User } from 'firebase/auth'
import { auth } from '@/lib/firebase/auth'
import {
  ATTENDEE_SIGN_IN_PATH, isAttendeePath, isAttendeePrincipalUser, signOutDefaultAppPrincipal,
} from '@/lib/auth/attendeePrincipalClient'

// ─── Attendee Auth Batch A (E5) · an attendee principal is never an organizer user here ───
// This provider runs on the DEFAULT (organizer) Firebase app. A signed-in user whose token carries a
// principal claim (an attendee account) is SCREENED OUT before it is exposed: it is never published as
// `user`/`token`, the default app is signed out, and the browser is sent to the attendee sign-in page
// (unless it is already in the attendee experience). Every other user — organizers, staff, unclassified
// legacy accounts (D4) — is published exactly as before. The separate in-memory 'rd-attendee' app of
// Batch C is a different Auth instance and is never observed or signed out by this provider.
let attendeeRedirectStarted = false

async function screenDefaultAppUser(u: User | null): Promise<User | null> {
  if (!u) return null
  if (!(await isAttendeePrincipalUser(u))) return u
  await signOutDefaultAppPrincipal(auth)
  if (typeof window !== 'undefined' && !attendeeRedirectStarted && !isAttendeePath(window.location.pathname)) {
    attendeeRedirectStarted = true
    window.location.replace(ATTENDEE_SIGN_IN_PATH)
  }
  return null
}

export interface AuthContextValue {
  /** undefined = auth still resolving · null = signed out · User = signed in. */
  user: User | null | undefined
  /**
   * Reactive fresh ID token, kept current by onIdTokenChanged (silent ~hourly refresh
   * + revocation). undefined = resolving · null = signed out · string = current token.
   * Consumers that previously kept their own onIdTokenChanged-refreshed token read this.
   */
  token: string | null | undefined
  /** Imperative fresh ID token for the current user (null when signed out). Pass true to force-refresh. */
  getToken: (forceRefresh?: boolean) => Promise<string | null>
}

const AuthContext = createContext<AuthContextValue | null>(null)

export function AuthProvider({ children }: { children: React.ReactNode }) {
  // undefined until the first listener callback fires (Firebase resolves cached state
  // synchronously-ish, no network round-trip), then null | User.
  const [user,  setUser]  = useState<User | null | undefined>(undefined)
  const [token, setToken] = useState<string | null | undefined>(undefined)

  useEffect(() => {
    // onAuthStateChanged: sign-in / sign-out + identity.
    //
    // RD-CHECKIN-AUDIT L7 — the ONE place every sign-out passes through (the header, settings, the session
    // manager's idle expiry and cross-tab logout, staff login, revocation). When a signed-in account goes
    // away — or the device switches to another account — the offline check-in ATTENDEE cache (a whole
    // event's names and ticket codes) is cleared. Unsynced admissions are kept for their operator's next
    // session (lib/checkin/offlineDb.clearDeviceCacheOnSignOut never deletes a pending or conflicted scan).
    //
    // RD-CHECKIN-RELEASE C — on the FIRST resolution of every page load as well as on every change. A sign-out
    // that navigates away at once (the header does) kills the in-page clear; the next page load — signed out,
    // or as another account — finishes it (offlineDb.reconcileDeviceAccount). That function never creates the
    // check-in database, so an anonymous visitor still never opens it.
    let first = true
    let lastUid: string | null = null
    let cancelled = false
    // Batch A · each listener screens the user (screenDefaultAppUser) before publishing it. A newer
    // callback supersedes an older one still being screened, so a stale result never overwrites it.
    let authSeq = 0
    const unsubAuth = onAuthStateChanged(auth, raw => {
      const seq = ++authSeq
      void screenDefaultAppUser(raw).then(u => {
        if (cancelled || seq !== authSeq) return
        setUser(u)
        const uid = u?.uid ?? null
        if (first || uid !== lastUid) {
          void import('@/lib/checkin/offlineDb')
            .then(m => m.reconcileDeviceAccount(uid))
            .catch(() => { /* best-effort: the next load or event selection reconciles again */ })
        }
        first = false
        lastUid = uid
      })
    })

    // onIdTokenChanged: sign-in/out + every silent token refresh (~hourly) + revocation.
    // It owns the shared token cache (Firebase reuses the same User object on a refresh,
    // so `user` identity alone can't signal a token change — `token` does). It also feeds
    // `user`, so the two listeners agree; a same-reference setUser is a no-op re-render.
    let tokenSeq = 0
    const unsubToken = onIdTokenChanged(auth, async raw => {
      const seq = ++tokenSeq
      const u = await screenDefaultAppUser(raw)
      if (cancelled || seq !== tokenSeq) return
      setUser(u)
      if (!u) { setToken(null); return }
      const t = await u.getIdToken()
      if (!cancelled && seq === tokenSeq) setToken(t)
    })

    return () => { cancelled = true; unsubAuth(); unsubToken() }
  }, [])

  const getToken = useCallback(
    (forceRefresh = false): Promise<string | null> =>
      auth.currentUser ? auth.currentUser.getIdToken(forceRefresh) : Promise.resolve(null),
    [],
  )

  return <AuthContext.Provider value={{ user, token, getToken }}>{children}</AuthContext.Provider>
}

/** The ONE client auth hook. Must be used within <AuthProvider> (mounted per surface — see the list above). */
export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext)
  if (!ctx) throw new Error('useAuth() must be used within <AuthProvider>')
  return ctx
}
