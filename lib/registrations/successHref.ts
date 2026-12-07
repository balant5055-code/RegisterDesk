// Team Registration 2.0 · B2 — the registration success page URL the registering browser navigates to. PURE and
// browser-safe (no server imports, no secrets): the booking token, when there is one, was ISSUED by the server to this
// browser in its own registration answer (submit / verify-payment / payment-status / create-order) and is only passed
// on. It is present only for a team (member-model) booking; every other booking's URL is exactly as before.

export function registrationSuccessHref(eventSlug: string, registrationId: string, bookingToken?: string | null): string {
  const base = `/events/${eventSlug}/register/success?fresh=1&id=${registrationId}`
  return typeof bookingToken === 'string' && bookingToken ? `${base}&token=${encodeURIComponent(bookingToken)}` : base
}
