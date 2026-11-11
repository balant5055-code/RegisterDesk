// PL-A6 · P2-11 / P2-12 — what an organizer's balance and payout profile MEAN, defined once. PURE (no SDK), so the
// server routes and the organizer screens read the same definition; the screens never re-derive a figure the server
// computed. Server validation (POST /api/organizer/settlements) stays authoritative — these only describe it.

// UCR-1C — the client-safe rules module: this file is imported by a CLIENT page (payout-profile), and the server-side
// payoutExposure.ts reads Firestore through firebase-admin, which must never reach the browser bundle.
import { withdrawableAfterExposure, type PayoutExposure } from '@/lib/settlements/payoutExposureRules'

/**
 * The organizer's workspace wallet, split by what the money can do (integer paise):
 *   pending       — earned, not yet released (T+N hold); not withdrawable
 *   available     — released to the wallet (raw); INCLUDES money already requested for payout
 *   inTransit     — requested for payout, not yet transferred (reserved out of `available`)
 *   heldBack      — reserved against unresolved exposure: open clawbacks, cancellation liabilities, payment
 *                   disputes and refunds in flight (lib/settlements/payoutExposure — the exact figure the payout
 *                   request subtracts); null when it cannot be verified right now
 *   withdrawable  — what a payout request may take NOW: available − inTransit − heldBack, never < 0 — the SAME
 *                   withdrawableAfterExposure the server's request transaction uses. 0 when exposure is unverifiable
 *                   (the server refuses every request then).
 *   paidOut       — transferred to the organizer's bank (settledPaise; credited only by a confirmed transfer)
 */
export interface OrganizerBalance {
  pendingPaise: number
  availablePaise: number
  inTransitPaise: number
  heldBackPaise: number | null
  withdrawablePaise: number
  paidOutPaise: number
  /** the parts of heldBack, for the explanation (null when unverifiable) */
  heldBackParts: { clawbacksPaise: number; liabilitiesPaise: number; disputesPaise: number; refundsInFlightPaise: number } | null
  exposureVerifiable: boolean
}

const int = (v: unknown): number => (typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : 0)

/** PURE — the balance breakdown from the wallet document and the server's exposure read. */
export function organizerBalance(wallet: { pendingPaise?: unknown; availablePaise?: unknown; inTransitPaise?: unknown; settledPaise?: unknown } | null,
  exposure: PayoutExposure | null): OrganizerBalance {
  const available = int(wallet?.availablePaise), inTransit = int(wallet?.inTransitPaise)
  return {
    pendingPaise: int(wallet?.pendingPaise),
    availablePaise: available,
    inTransitPaise: inTransit,
    heldBackPaise: exposure ? exposure.totalPaise : null,
    withdrawablePaise: exposure ? withdrawableAfterExposure(available, inTransit, exposure) : 0,
    paidOutPaise: int(wallet?.settledPaise),
    heldBackParts: exposure ? {
      clawbacksPaise: exposure.clawbackOutstandingPaise, liabilitiesPaise: exposure.liabilityReservedPaise,
      disputesPaise: exposure.disputeReservedPaise, refundsInFlightPaise: exposure.refundReservedPaise ?? 0,
    } : null,
    exposureVerifiable: !!exposure,
  }
}

/**
 * P2-12 — the payout profile's readiness. The data model carries `isVerified` (set only by a Super Admin, reset on every
 * organizer edit) and `rejectionNote` (set on rejection, cleared on verification):
 *   missing               — no profile document
 *   rejected              — not verified, with a rejection note (the organizer must correct and resubmit)
 *   pending_verification  — not verified, no note (submitted or edited, awaiting the Super Admin's review)
 *   verified              — isVerified === true — the ONLY state a payout request is accepted in (isPayoutProfileVerified)
 */
export type PayoutProfileState = 'missing' | 'pending_verification' | 'rejected' | 'verified'
export interface PayoutProfileReadiness { state: PayoutProfileState; ready: boolean; rejectionNote: string | null }

export function payoutProfileReadiness(profile: { isVerified?: unknown; rejectionNote?: unknown } | null | undefined): PayoutProfileReadiness {
  if (!profile) return { state: 'missing', ready: false, rejectionNote: null }
  if (profile.isVerified === true) return { state: 'verified', ready: true, rejectionNote: null }
  const note = typeof profile.rejectionNote === 'string' && profile.rejectionNote.trim() ? profile.rejectionNote.trim() : null
  return note ? { state: 'rejected', ready: false, rejectionNote: note } : { state: 'pending_verification', ready: false, rejectionNote: null }
}
