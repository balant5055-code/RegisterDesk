// Attendee Auth · Batch C — the SEPARATE 'rd-attendee' Firebase app, used ONLY by the attendee email/password flows.
// Browser-only.
//
// Why separate (Batch A, E5): the default Firebase app is the ORGANIZER client (components/auth/AuthProvider, the
// organizer login page) with persisted sign-in. An attendee password sign-in must never land there — it would boot
// the organizer UI (which signs attendee principals out) and could leave a persisted credential behind. This app:
//   • is a different Firebase App + Auth instance ('rd-attendee'), so the organizer's auth state never sees it;
//   • uses IN-MEMORY persistence — nothing is written to localStorage / IndexedDB, and a reload forgets it;
//   • is signed out immediately after its ID token has been exchanged for the attendee session cookie
//     (POST /api/attendee/auth/password-session). The cookie session — not Firebase — is the attendee's session.
// It also runs Firebase's own password-reset verification (verifyPasswordResetCode / confirmPasswordReset).

import { initializeApp, getApps, type FirebaseApp } from 'firebase/app'
import { initializeAuth, inMemoryPersistence, connectAuthEmulator, type Auth } from 'firebase/auth'
import { firebaseConfig } from '@/lib/firebase/config'
import { USE_FIREBASE_EMULATOR, EMULATOR_HOST, EMULATOR_PORTS } from '@/lib/firebase/emulator'

export const ATTENDEE_FIREBASE_APP = 'rd-attendee'

let cached: Auth | null = null

/** The 'rd-attendee' Auth instance (created on first use). Never the default (organizer) Auth. */
export function attendeeAuth(): Auth {
  if (cached) return cached
  const app: FirebaseApp = getApps().find(a => a.name === ATTENDEE_FIREBASE_APP) ?? initializeApp(firebaseConfig, ATTENDEE_FIREBASE_APP)
  const auth = initializeAuth(app, { persistence: inMemoryPersistence })
  if (USE_FIREBASE_EMULATOR) {
    try { connectAuthEmulator(auth, `http://${EMULATOR_HOST}:${EMULATOR_PORTS.auth}`, { disableWarnings: true }) } catch { /* already connected */ }
  }
  cached = auth
  return auth
}
