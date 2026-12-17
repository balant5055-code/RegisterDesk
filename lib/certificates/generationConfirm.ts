// What the organizer is asked to confirm before certificates are generated. PURE, client-safe.
//
// The wording follows what generation really does (lib/certificates/generate.ts, lib/certificates/whatsapp.ts):
// only a NEW certificate uses certificate capacity and can trigger a WhatsApp message, that message has several
// conditions, and generation never emails. Change the code there ⇒ check the wording here.

/** One requested generation, captured when the dialog opens. */
export type GenerationRequest =
  | { kind: 'all' }
  | { kind: 'checked_in' }
  | { kind: 'selected'; registrationIds: string[] }
  | { kind: 'single';   registrationId: string; attendeeName: string }

/** Registration totals for the event-wide scopes. undefined = still loading · null = could not be read. */
export type ScopeTotals = { confirmed: number; checkedIn: number } | null | undefined

export const GENERATION_SCOPE_LABELS: Record<GenerationRequest['kind'], string> = {
  all:        'All confirmed registrations',
  checked_in: 'Checked-in registrations',
  selected:   'Selected registrations',
  single:     'One attendee',
}

/** The number of registrations in scope, or null when it is not known. */
export function generationCount(req: GenerationRequest, totals: ScopeTotals): number | null {
  if (req.kind === 'single')   return 1
  if (req.kind === 'selected') return req.registrationIds.length
  if (!totals) return null
  return req.kind === 'all' ? totals.confirmed : totals.checkedIn
}

export function generationCountText(req: GenerationRequest, totals: ScopeTotals): string {
  const n = generationCount(req, totals)
  if (n !== null) return n.toLocaleString('en-IN')
  return totals === undefined ? 'Counting…' : 'Not available — the job shows the total once it starts'
}

const WHATSAPP_FACT =
  'Attendees who get a new certificate may be sent a WhatsApp message with a link to this event’s certificate page. It is sent only if WhatsApp is on for this event, message balance is left, and the attendee has a valid phone number and hasn’t opted out. Delivery is not guaranteed.'

/**
 * The same facts for the Check-in screen's bulk action. It starts the same job engine for every confirmed
 * registration, so the same notification rules apply.
 */
export const CHECKIN_GENERATION_FACTS: readonly string[] = [
  WHATSAPP_FACT,
  'Existing certificates are reused and don’t trigger another message.',
  'No email is sent at this step.',
]

/** Plain statements of what happens after "Yes, generate". */
export function generationFacts(req: GenerationRequest): string[] {
  return [
    req.kind === 'single'
      ? 'A certificate will be generated and will use this event’s certificate capacity. If this attendee already has this certificate, no new one is created.'
      : 'Certificates will be generated. Each new one uses this event’s certificate capacity. Anyone who already has this certificate is skipped.',
    WHATSAPP_FACT,
    // The issue route resolves the event's programs; a bulk job always uses the active template and this type.
    ...(req.kind === 'single' ? ['If one of this event’s programs matches this attendee, that program’s template and certificate type are used.'] : []),
    'No email is sent. You can email certificates later from the Recipients tab.',
  ]
}

/**
 * Takes the ONE submission a confirmation allows. Synchronous, so a second click in the same frame — before React
 * has re-rendered the button as disabled — is refused. Each opened dialog is a new request object.
 */
export function claimSubmission(submitted: { current: GenerationRequest | null }, req: GenerationRequest): boolean {
  if (submitted.current === req) return false
  submitted.current = req
  return true
}
