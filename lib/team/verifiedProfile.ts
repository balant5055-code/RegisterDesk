// F6 · the caller's users/{uid} snapshot, when verifyCaller's classification already read it in
// THIS request — so the authorizers' moderation check (and the dashboard's profile) reuse it
// instead of reading the same document again.
//
// Held in a WeakMap keyed by the VerifiedCaller object verifyCaller returned: the caller shape
// every route sees is unchanged, the snapshot can never be spread into or serialized with a
// response, and it is released with the request. Absent for a staff credential or an attendee
// claim (no profile was read) — readers then fall back to their own read, exactly as before.
//
// This changes WHICH read answers, never WHAT is checked: checkRevoked, email verification,
// attendee refusal and moderation all run as before.

const VERIFIED_PROFILE = new WeakMap<object, unknown>()

export function rememberVerifiedProfile(caller: object, snap: unknown): void {
  if (snap !== undefined && snap !== null) VERIFIED_PROFILE.set(caller, snap)
}

/** The caller's users/{uid} snapshot read during verification, or undefined. */
export function verifiedProfileSnapshot(caller: object): unknown {
  return VERIFIED_PROFILE.get(caller)
}
