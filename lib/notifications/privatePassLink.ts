// RD-PASS-ACCESS G-5 — email the ORGANIZER the direct registration link of each Private pass.
//
// A Private pass is hidden from every public listing, so the organizer needs its link to share it.
// When an event is published — or a pass on a live event becomes an eligible Private pass — the
// organizer receives ONE email per pass with the canonical link /events/{slug}/register?passId={id}.
// Attendees are never emailed; the organizer decides whom to share the link with.
//
// ═══ ONE SEND PER ACTIVATION (idempotency) ═══════════════════════════════════════════════════════
// Server-only ledger `privatePassLinkNotices/{slug}__{passId}` { notified, episode }. In ONE
// transaction: read the ledger; when the pass is eligible and the ledger does not say "notified",
// bump the episode, mark it notified and STAGE the outbox message `ppl_{slug}_{passId}_{episode}`
// (lib/notifications/outbox — create, so a duplicate id can never be written twice). Two concurrent
// syncs conflict on the ledger and Firestore retries one, which then finds "notified" and does
// nothing. Repeated publishes, retries and duplicate invocations therefore send nothing new.
// The ledger is reset (notified: false) only when the pass STOPS being an active Private pass (made
// public / invite only, switched off, removed) — so re-enabling it later is a new activation and sends
// a fresh email for THAT pass only. Closing / reopening the event never resets it.
// Temporary states (sold out, window ended, licence held) neither send nor reset.
//
// ═══ DELIVERY ════════════════════════════════════════════════════════════════════════════════════
// The existing durable outbox (SES through the notification engine): lease-claimed, per-recipient
// delivered map (a reached recipient is never re-sent), backoff retries, terminal `failed` with
// lastError, drained by the ops-alerts cron. A delivery failure never touches the event or pass.
// Recipient: the organizer's account email from users/{uid} / Firebase Auth (resolveOrganizerEmailIdentity),
// resolved at delivery from the event's own `uid` — never from a request.
//
// ═══ ELIGIBILITY ═════════════════════════════════════════════════════════════════════════════════
// The registration gate itself (lib/registrations/gate): the email is sent only when the gate would
// admit a registration for the pass now — or will once its sales window / the registration window
// opens, in which case the email says when. Anything else (sold out, ended, licence inactive, event
// not live, pass off) sends nothing.

import { FieldValue } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { checkRegistrationGate } from '@/lib/registrations/gate'
import { buildRegisterHref } from '@/lib/events/registerHref'
import { emailUrl } from '@/lib/email/appUrl'
import { passVisibilityMode, isPassActive } from '@/lib/passes/passAccess'
import { eventRequiresInviteCode } from '@/lib/registrations/inviteCode'
import { after } from 'next/server'
import { stageOutboxMessage, deliverOutboxMessage, type OutboxMessageInput } from './outbox'
import { idPart } from './organizerNotice'

export const PRIVATE_PASS_LINK_LEDGER = 'privatePassLinkNotices'

type Rec = Record<string, unknown>
const rec = (v: unknown): Rec => (v && typeof v === 'object' && !Array.isArray(v) ? v as Rec : {})
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')

export const privatePassLedgerId = (slug: string, passId: string) => `${idPart(slug)}__${idPart(passId)}`
export const privatePassOutboxId = (slug: string, passId: string, episode: number) => `ppl_${idPart(slug)}_${idPart(passId)}_${episode}`

/** The gate reasons that mean "not yet" rather than "no": the email still goes, naming the opening. */
const OPENS_LATER = new Set(['REGISTRATION_NOT_OPEN', 'PASS_SALES_NOT_OPEN'])

export type PrivatePassDecision =
  | { action: 'send'; opensOn: string | null }
  | { action: 'reset' }      // no longer a Private pass on a live event → the next activation emails again
  | { action: 'none' }       // temporarily unavailable, or not applicable

/**
 * PURE — what to do for one pass, from the stored event, the pass and the gate's answer.
 * `gateReason` null ⇒ the gate admitted the pass.
 */
export function decidePrivatePassLink(event: Rec, pass: Rec | null, gate: { allowed: boolean; reason?: string } | null): PrivatePassDecision {
  // Reset only when the PASS stops being an active Private pass (made public / invite only, switched off,
  // removed). An event that is merely not live right now (registrations closed, under review) sends nothing
  // and keeps the ledger, so closing and reopening never re-sends a link already emailed.
  if (!pass || !isPassActive(pass) || passVisibilityMode(pass) !== 'private' || !str(pass.name)) return { action: 'reset' }
  if (event.lifecycleStatus !== 'published' || !gate) return { action: 'none' }
  if (gate.allowed) return { action: 'send', opensOn: null }
  if (gate.reason && OPENS_LATER.has(gate.reason)) {
    const pricing = rec(event.pricing)
    const opensOn = gate.reason === 'PASS_SALES_NOT_OPEN' ? str(pass.salesStartDate) : str(pricing.registrationOpenDate)
    return { action: 'send', opensOn: opensOn || null }
  }
  return { action: 'none' }
}

/** PURE — the outbox message (generic organizer layout; the CTA and a fact both carry the link). */
export function privatePassLinkMessage(a: {
  slug: string; passId: string; episode: number; organizerUid: string
  eventName: string; passName: string; opensOn: string | null
  /** RD-PRIVREG-01 — the event also asks for its invite code. Says so; the code itself is never passed in. */
  inviteCodeRequired?: boolean
}): OutboxMessageInput {
  const path = buildRegisterHref(a.slug, a.passId)
  let link = path
  try { link = emailUrl(path) } catch { /* the outbox makes the path absolute at delivery */ }
  const opening = a.opensOn ? ` Registration through this link opens on ${a.opensOn}; until then the link shows when it opens.` : ''
  return {
    id: privatePassOutboxId(a.slug, a.passId, a.episode),
    audience: { kind: 'organizer', organizerUid: a.organizerUid },
    subject: `Private registration link: ${a.passName} — ${a.eventName}`.slice(0, 200),
    heading: 'Your private pass registration link',
    intro: `"${a.passName}" is a Private pass, so it is not listed on your public event page or in event search. ` +
      (a.inviteCodeRequired
        ? 'Your event also requires an invite code: participants need BOTH the direct link below and your event\'s invite code to register, ' +
          `subject to the pass's sales window and capacity.${opening} ` +
          'For security the code is not included in this email — send it to participants yourself, together with the link. '
        : `Anyone who has the link below can register for it, subject to the pass's sales window and capacity.${opening} `) +
      'Share the link only with the people you want to register — for example in an email or a private message. ' +
      'You can copy it again at any time from the Passes tab of your event.',
    facts: [
      { label: 'Event', value: a.eventName },
      { label: 'Pass', value: a.passName },
      { label: 'Registration link', value: link },
      ...(a.inviteCodeRequired ? [{ label: 'Invite code', value: 'Required — share it together with the link' }] : []),
      ...(a.opensOn ? [{ label: 'Registration opens', value: a.opensOn }] : []),
    ],
    path,
    ctaLabel: 'Open the registration link',
    inbox: { category: 'registration', type: 'private_pass_link', severity: 'info', eventId: a.slug, eventName: a.eventName },
  }
}

export interface PrivatePassSyncResult { queued: string[]; reset: number; skipped: number }

/**
 * Bring the Private-pass link emails of ONE event up to date. Idempotent and safe to call from any
 * number of places, concurrently, any number of times. Never throws: an email problem must never fail
 * the publish / edit that triggered it (the caller runs this after its own commit).
 */
export async function syncPrivatePassLinkNotices(slug: string): Promise<PrivatePassSyncResult> {
  const out: PrivatePassSyncResult = { queued: [], reset: 0, skipped: 0 }
  try {
    const eventRef = adminDb.collection('events').doc(slug)
    const snap = await eventRef.get()
    if (!snap.exists) return out
    const event = snap.data() as Rec
    const organizerUid = str(event.uid)
    const eventName = str(rec(rec(event.eventDetails).info).name) || 'your event'
    const passes = Array.isArray(rec(event.pricing).passes) ? (rec(event.pricing).passes as Rec[]) : []

    // Every Private pass now, plus every pass the ledger has on record (to reset ones that changed).
    const ledgerSnaps = await adminDb.collection(PRIVATE_PASS_LINK_LEDGER).where('slug', '==', slug).get()
    const ids = new Set<string>([
      ...passes.filter(p => passVisibilityMode(p) === 'private').map(p => str(p.id)).filter(Boolean),
      ...ledgerSnaps.docs.map(d => str(d.get('passId'))).filter(Boolean),
    ])

    for (const passId of ids) {
      const pass = passes.find(p => str(p.id) === passId) ?? null
      const wantsGate = pass && event.lifecycleStatus === 'published' && passVisibilityMode(pass) === 'private' && isPassActive(pass)
      const gate = wantsGate ? await checkRegistrationGate(slug, passId).catch(() => null) : null
      const decision = decidePrivatePassLink(event, pass, gate)
      if (decision.action === 'none') { out.skipped++; continue }
      if (decision.action === 'send' && !organizerUid) { out.skipped++; continue }

      const ledgerRef = adminDb.collection(PRIVATE_PASS_LINK_LEDGER).doc(privatePassLedgerId(slug, passId))
      const queuedId = await adminDb.runTransaction(async txn => {
        const l = await txn.get(ledgerRef)
        const ld = (l.data() ?? {}) as { notified?: boolean; episode?: number }
        if (decision.action === 'reset') {
          if (l.exists && ld.notified === true) {
            txn.set(ledgerRef, { notified: false, resetAt: FieldValue.serverTimestamp() }, { merge: true })
            return 'reset'
          }
          return null
        }
        if (ld.notified === true) return null                       // this activation was already emailed
        const episode = (typeof ld.episode === 'number' ? ld.episode : 0) + 1
        const msg = privatePassLinkMessage({
          slug, passId, episode, organizerUid, eventName, passName: str(pass!.name), opensOn: decision.opensOn,
          inviteCodeRequired: eventRequiresInviteCode(event),
        })
        txn.set(ledgerRef, {
          slug, passId, notified: true, episode, outboxId: msg.id, notifiedAt: FieldValue.serverTimestamp(),
        }, { merge: true })
        stageOutboxMessage(txn, msg)
        return msg.id
      })
      if (queuedId === 'reset') out.reset++
      else if (queuedId) out.queued.push(queuedId)
      else out.skipped++
    }
  } catch (err) {
    // The publish / edit already committed. The next trigger (or a retry) re-runs this idempotently.
    console.error('[private-pass-link] sync failed', { slug, err: err instanceof Error ? err.message : String(err) })
  }
  return out
}

/**
 * Run the sync AFTER the caller's response (Next after()), then deliver what it queued in the same
 * background task. Anything not delivered here (timeout, SES failure) is retried by the outbox drain
 * (ops-alerts cron) — never re-staged, so never sent twice.
 */
export function schedulePrivatePassLinkSync(slug: string | null | undefined): void {
  if (!slug) return
  const run = async () => {
    const r = await syncPrivatePassLinkNotices(slug)
    for (const id of r.queued) await deliverOutboxMessage(id).catch(() => undefined)
  }
  try { after(run) } catch { void run() }
}

/**
 * The same, for routes that know only the organizer and the draft id (status / restore). The slug is the
 * live event owned by THAT organizer with THAT draft — looked up in the background task, never taken from
 * the request. No live event ⇒ nothing to do.
 */
export function schedulePrivatePassLinkSyncForDraft(organizerUid: string, draftId: string): void {
  if (!organizerUid || !draftId) return
  const run = async () => {
    const snap = await adminDb.collection('events').where('uid', '==', organizerUid).where('draftId', '==', draftId).limit(1).get()
    if (snap.empty) return
    const r = await syncPrivatePassLinkNotices(snap.docs[0].id)
    for (const id of r.queued) await deliverOutboxMessage(id).catch(() => undefined)
  }
  const safe = () => run().catch(err => console.error('[private-pass-link] draft sync failed', { draftId, err: err instanceof Error ? err.message : String(err) }))
  try { after(safe) } catch { void safe() }
}
