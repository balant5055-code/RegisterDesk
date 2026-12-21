// RD-CERT-CAPACITY-UX-01 / RD-CERT-JOB-CAPACITY-01 · certificate capacity, read for display and for
// the bulk-job pre-check. Server only.
//
// The AUTHORITY is unchanged: generateCertificate reserves one unit per NEW certificate inside a
// transaction (reserveServiceUnits) and refuses with 402 when none is left. Everything here is a
// read that mirrors that decision, so the workspace and the job route can refuse EARLY — never a
// substitute for the reservation, and never a reason to refuse work that needs no capacity.
//
// Only creating a certificate that does not exist yet uses capacity. A certificate is "existing"
// per (eventId, registrationId, certificateType) — generateCertificate's fast path — whatever its
// status, so re-runs, emails, downloads, regeneration and verification never need capacity.

import { adminDb } from '@/lib/firebase/admin'
import { readServiceAllowances, decideReserve, ledgerLine, availableUnits, unavailableUnits, type ServiceLedgerDoc } from '@/lib/licensing/serviceAllowanceLedger'
import { increaseLimitHref, certificatesTabHrefFor } from '@/lib/wallet/purchaseIntent'
import { COLLECTIONS } from './constants'
import { certificateExclusion, EXCLUDING_PAYMENT_STATUSES } from './eligibility'
import type { CertificateJob, CertificateType } from './types'
import { teamAwareCertificateTargets } from './memberCertificates'

/**
 * The event's prepaid certificate capacity (License & Services → `eventServiceAllowances`).
 * `state` is decideReserve(…, 'certificates', 1) — the decision generateCertificate makes.
 */
export interface CertificateCapacityStatus {
  state:      'available' | 'none' | 'exhausted'
  /** Units bought for (or carried into) this event. */
  purchased:  number
  used:       number
  /** Units a new certificate may take now (after any refund hold). */
  available:  number
  /** Units whose money was returned, or that were moved to another event. Absent ⇒ none. */
  refunded?:    number
  carriedOut?:  number
  /** A purchase of certificates was started and not finished (set by the stats route). */
  purchasePending?: boolean
  /** The existing License & Services purchase path for certificates. */
  manageHref: string
  /** CERT-P1 — false only when the event's status means no certificates can be bought for it (set by the stats route). */
  canPurchase?: boolean
  /** CERT-P1 — why not, when it is only for now: a refund / carry-forward request for certificates awaits a decision. */
  purchasePaused?: 'request_open'
}

/** Reads the ledger for a draft the caller has already proven it owns. Throws on a read failure. */
export async function readCertificateCapacity(draftId: string): Promise<CertificateCapacityStatus> {
  return certificateCapacityFrom(await readServiceAllowances(draftId), draftId)
}

/** Pure — the same status from a ledger already read (undefined ⇒ no ledger: nothing bought). */
export function certificateCapacityFrom(ledger: ServiceLedgerDoc | undefined, draftId: string): CertificateCapacityStatus {
  const l = ledgerLine(ledger, 'certificates')
  const mode = decideReserve(ledger, false, 'certificates', 1).mode
  return {
    state:      mode === 'allowance' ? 'available' : l.purchased + l.carriedIn <= 0 ? 'none' : 'exhausted',
    purchased:  l.purchased + l.carriedIn,
    used:       l.consumed,
    // OP-A3 · LIC-1 — minus units held by a licence refund OR an external payment reversal
    available:  Math.max(0, availableUnits(l) - unavailableUnits(ledger, 'certificates')),
    ...(l.refunded ? { refunded: l.refunded } : {}), ...(l.carriedOut ? { carriedOut: l.carriedOut } : {}),
    // RD-PURCHASE-RETURN-01 — after the purchase, back to this event's Certificates tab.
    manageHref: increaseLimitHref(draftId, 'certificates', certificatesTabHrefFor(draftId)),
  }
}

/** Above this many explicit ids the exact pre-count is skipped (the reservation still guards). */
export const EXACT_ID_PRECHECK_MAX = 1000

/** Ids per query. Firestore allows 100 filters and counts each of the four conditions once per id, so its `in` limit of
 *  30 is not reachable here: 25 already failed, and the failure silently skipped this check. */
const ID_CHUNK = 20

const countOf = async (q: FirebaseFirestore.Query) => (await q.count().get()).data().count

/**
 * A LOWER BOUND on the new certificates a bulk job will create — `null` when no bound can be
 * given cheaply. Lower bound because the refusal it feeds must be certain:
 *   • scope all / checked_in: eligible targets (confirmed, minus refunded and payment-pending — those
 *     are refused as ineligible and take no unit) minus EVERY certificate of this type already on the event
 *     (some may be outside the scope, which only lowers the bound);
 *   • explicit ids (≤ EXACT_ID_PRECHECK_MAX): exact — eligible registrations of this event without
 *     a certificate of this type;
 *   • a program filter, or more explicit ids: null (the filter can shrink the target set to zero).
 */
export async function newCertificatesAtLeast(args: {
  organizerUid: string; eventId: string; eventSlug: string
  /** null ⇒ programs decide the type per participant: every existing certificate counts, which only lowers the bound. */
  certificateType: CertificateType | null
  scope: CertificateJob['scope']; registrationIds: string[] | null; programFilter: boolean
}): Promise<number | null> {
  if (args.programFilter) return null
  const ofEvent = adminDb.collection(COLLECTIONS.CERTIFICATES)
    .where('eventId', '==', args.eventId)
    .where('organizerUid', '==', args.organizerUid)
  const certs = args.certificateType ? ofEvent.where('certificateType', '==', args.certificateType) : ofEvent
  // A replaced certificate is history: the one that took its place is the participant's.
  const countCurrent = async () => {
    const [every, replaced] = await Promise.all([countOf(certs), countOf(certs.where('status', '==', 'replaced'))])
    return every - replaced
  }

  if (args.registrationIds) {
    const ids = [...new Set(args.registrationIds)]
    if (ids.length > EXACT_ID_PRECHECK_MAX) return null
    const [regs, have] = await Promise.all([
      adminDb.getAll(...ids.map(id => adminDb.collection('registrations').doc(id))),
      Promise.all(Array.from({ length: Math.ceil(ids.length / ID_CHUNK) }, (_, i) =>
        certs.where('registrationId', 'in', ids.slice(i * ID_CHUNK, (i + 1) * ID_CHUNK)).get())),
    ])
    const issued = new Set(have.flatMap(s => s.docs).filter(d => d.get('status') !== 'replaced').map(d => d.get('registrationId') as string))
    return regs.filter(s => {
      const r = s.data() as { organizerUid?: string; eventSlug?: string; status?: string; paymentStatus?: string } | undefined
      return !!r && r.organizerUid === args.organizerUid && r.eventSlug === args.eventSlug
        && !certificateExclusion(r) && !issued.has(s.id)
    }).length
  }

  // Final-audit H1 — team-aware targets (one per eligible member, refunded bookings' targets removed). Still a LOWER
  // bound (minus every existing certificate). Unreadable / flag off ⇒ the booking count below, as before.
  if (args.scope === 'checked_in' || args.scope === 'all') {
    const [team, existingCerts] = await Promise.all([
      teamAwareCertificateTargets(args.organizerUid, args.eventSlug, args.scope),
      countCurrent().catch(() => null),
    ])
    if (team && existingCerts !== null) return Math.max(0, team.targets - team.refundedTargets - existingCerts)
  }

  let roster = adminDb.collection('registrations')
    .where('organizerUid', '==', args.organizerUid)
    .where('eventSlug', '==', args.eventSlug)
    .where('status', '==', 'confirmed')
  if (args.scope === 'checked_in') roster = roster.where('checkedIn', '==', true)
  const [confirmed, existing, ...excluded] = await Promise.all([
    countOf(roster), countCurrent(), ...EXCLUDING_PAYMENT_STATUSES.map(s => countOf(roster.where('paymentStatus', '==', s))),
  ])
  return Math.max(0, confirmed - excluded.reduce((a, b) => a + b, 0) - existing)
}

export interface CertificateCapacityRequired {
  error:    string
  code:     'CERTIFICATE_CAPACITY_REQUIRED'
  capacity: CertificateCapacityStatus & { required: number; shortfall: number }
}

/**
 * The bulk-job pre-check. Refuses ONLY when the job certainly needs more new certificates than the
 * event can fund now; everything else is accepted and left to the per-certificate reservation —
 * which also settles concurrent jobs that each passed this check.
 */
export function certificateJobCapacityDecision(
  capacity: CertificateCapacityStatus, needAtLeast: number | null,
  /** The organizer confirmed issuing only as many as the credits allow: refused only when there are none. */
  limitToCredits = false,
): { ok: true } | { ok: false; body: CertificateCapacityRequired } {
  if (needAtLeast === null || needAtLeast <= 0 || needAtLeast <= capacity.available) return { ok: true }
  if (limitToCredits && capacity.available > 0) return { ok: true }
  const shortfall = needAtLeast - capacity.available
  return {
    ok: false,
    body: {
      error: capacity.available === 0
        ? 'Certificate capacity is required. Purchase certificate capacity in License & Services.'
        : `This job needs at least ${needAtLeast.toLocaleString('en-IN')} new certificates; only ${capacity.available.toLocaleString('en-IN')} can be issued. Purchase ${shortfall.toLocaleString('en-IN')} more in License & Services.`,
      code: 'CERTIFICATE_CAPACITY_REQUIRED',
      capacity: { ...capacity, required: needAtLeast, shortfall },
    },
  }
}
