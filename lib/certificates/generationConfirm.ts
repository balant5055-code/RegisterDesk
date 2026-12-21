// What the organizer is asked to confirm before certificates are generated. PURE, client-safe.
//
// The wording follows what generation really does (lib/certificates/generate.ts): only a NEW certificate uses certificate
// capacity, and generation never sends an email or a WhatsApp message. Change the code there ⇒ check the wording here.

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

/** Said wherever certificates are generated. Delivery is its own confirmed step (hub/DeliverDialog). */
export const NOTHING_IS_SENT_FACT = 'Nothing is sent. Each certificate is marked “Not sent” until you review the recipients and confirm a delivery in Recipients.'

/** The Check-in screen's bulk action: the same job engine, for every confirmed registration. */
export const CHECKIN_GENERATION_FACTS: readonly string[] = ['Existing certificates are kept.', NOTHING_IS_SENT_FACT]

/** Plain statements of what happens after "Yes, generate". */
export function generationFacts(req: GenerationRequest, programs = false): string[] {
  return [
    req.kind === 'single'
      ? 'A certificate will be generated and will use this event’s certificate capacity. If this attendee already has this certificate, no new one is created.'
      : 'Certificates will be generated. Each new one uses this event’s certificate capacity. Anyone who already has this certificate is skipped.',
    // One rule for a single issue and a bulk job (lib/certificates/programs.ts).
    ...(programs ? ['Where one of this event’s programs matches, that program’s template and certificate type are used.'] : []),
    NOTHING_IS_SENT_FACT,
  ]
}

/** The server's answer when a run would give people a second certificate, of another type (lib/certificates/typeConflict.ts). */
export const DIFFERENT_TYPE_CODE = 'DIFFERENT_CERTIFICATE_TYPE'

/** What the organizer has explicitly accepted for one run. Sent with that request only. */
export interface GenerationAcceptance { confirmDifferentType?: boolean; limitToCredits?: boolean }

/** How the guided flow asks for a run: whether programs decide, and which design versions were approved in the preview. */
export interface GenerationChoices { applyPrograms?: boolean; approvedVersionIds?: string[] }

export interface GenerationQuestion { title: string; message: string; confirmLabel: string; accept: GenerationAcceptance }

/**
 * A refusal the organizer can answer, as a question; null ⇒ an ordinary error. `bulk` — one certificate cannot be
 * generated "in part", so a credit shortage is only a question for a run of many.
 */
export function generationQuestion(body: unknown, bulk: boolean): GenerationQuestion | null {
  const b = (body ?? {}) as { code?: string; error?: string; capacity?: { available?: number; required?: number } }
  if (b.code === DIFFERENT_TYPE_CODE) {
    return { title: 'Issue a second certificate type?', message: b.error ?? '', confirmLabel: 'Yes, issue the other type', accept: { confirmDifferentType: true } }
  }
  const available = b.capacity?.available ?? 0
  if (bulk && b.code === 'CERTIFICATE_CAPACITY_REQUIRED' && available > 0) {
    const n = available.toLocaleString('en-IN')
    const required = (b.capacity?.required ?? 0).toLocaleString('en-IN')
    return {
      title: 'Not enough certificate credits',
      message: `At least ${required} new certificates are needed, but only ${n} credit${available === 1 ? ' is' : 's are'} left. You can generate ${n} now; the other participants will not get one until you buy more credits and run this again.`,
      confirmLabel: `Generate ${n} now`, accept: { limitToCredits: true },
    }
  }
  return null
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
