// F-04 — the ONE authoritative answer to "may this draft still buy through the pre-publish (draft) commerce
// flow, and may a payment on its draft-flow order still be applied?". The legacy `status` field cannot answer it:
// reject, archive, restore and unpublish all write `status: 'draft'` back onto the draft (lib/events/lifecycle.ts),
// so a previously submitted event looks like a never-submitted draft to anything that reads `status` alone.
//
//   never_submitted — the draft was never submitted: no submission marker on it, and no `events/{slug}` bound to it
//                     (publish writes `events/{slug}.draftId` and `draft.publishedAt` in ONE transaction). The draft
//                     commerce flow (activation `lic_`, add-on `add_`) is for this.
//   submitted       — it was submitted at least once (live, in review, rejected, unpublished, archived, restored,
//                     cancelled, completed …). It buys only through the event-dashboard flows, which have their own
//                     lifecycle rules (capacityChange.isPurchaseEligibleLifecycle).
//   deleted         — the event is being deleted or was deleted: an `eventDeletionGates/{slug}` whose `eventId` is this
//                     draft is `in_progress` or `completed` (lib/events/eventDeletionGate.ts — the gate is opened
//                     before anything is destroyed, and completed in the same transaction that removes the draft and
//                     `events/{slug}`). The gated deletion is the only code that removes a draft (firestore.rules
//                     grants no client delete), so the gate — not the draft's absence — is the authoritative record.
//                     F-05b — a NEVER-SUBMITTED draft is also removed by DELETE /api/organizer/drafts/[draftId], which
//                     opens no gate: in the transaction that removes the draft it stamps `draftDeletedAt` on the
//                     draft's activation order `lic_{draftId}` (and supersedes a pending checkout on it). A missing
//                     draft with that stamp is 'deleted' as well — never 'never_submitted'.
//                     F-05b follow-up — a draft deleted BEFORE that stamp existed has no record at all. The draft
//                     document is the ONLY positive evidence that a never-submitted draft exists (it is never
//                     removed except by deletion; no draft-flow purchase runs without it), so a MISSING draft with
//                     no owned live event FAILS CLOSED: stage 'deleted' (diagnostic `draftMissing: true`). Its
//                     captured activation payment takes the F-04 deleted-event hold — never an activation.
//                     `deletion` keeps its meaning (a gate, or the draft-deletion record): add-on settlement
//                     (draftCommerce.activateAddonOrder) reads only `deletion` and is unchanged.
//
// Read it INSIDE the transaction that creates or settles an order (pass `txn`), so a lifecycle change cannot slip
// between the check and the write: the draft, its events and its deletion gates all join the read set.

import { adminDb } from '@/lib/firebase/admin'
import { EVENT_DELETION_GATES, deletionGateState } from '@/lib/events/eventDeletionGate'
import { LICENSE_ORDERS_COLLECTION } from './schema'

export type DraftCommerceStage = 'never_submitted' | 'submitted' | 'deleted'

/** Server-written markers that exist only once a draft has been submitted (publish / lifecycle transitions). */
const SUBMISSION_MARKERS = [
  'publishedAt', 'approvedAt', 'rejectedAt', 'unpublishedAt', 'archivedAt', 'restoredAt', 'cancelledAt', 'completedAt',
] as const

/**
 * PURE — the stage from the draft document, the number of `events/{slug}` bound to it for its owner, and whether an
 * owned deletion gate for it is in progress or completed. F-05b — the draft-deletion record on `lic_{draftId}` counts as
 * a completed deletion (readDraftCommerceStage passes it as `deletionGated`). A missing draft with no bound live event is
 * 'deleted' (fail closed — see the header): the draft-flow commerce stage can only be established FROM the draft.
 */
export function draftCommerceStage(draft: Record<string, unknown> | undefined, ownedLiveEvents: number, deletionGated = false): DraftCommerceStage {
  if (deletionGated) return 'deleted'
  if (ownedLiveEvents > 0) return 'submitted'
  if (!draft) return 'deleted'
  if (draft.status !== undefined && draft.status !== null && draft.status !== 'draft') return 'submitted'
  if (draft.lifecycleStatus !== undefined && draft.lifecycleStatus !== null && draft.lifecycleStatus !== 'draft') return 'submitted'
  if (SUBMISSION_MARKERS.some(k => draft[k] != null)) return 'submitted'
  return 'never_submitted'
}

export const draftDocRef = (organizerUid: string, draftId: string) => adminDb.doc(`users/${organizerUid}/eventDrafts/${draftId}`)
export const eventsForDraftQuery = (draftId: string) => adminDb.collection('events').where('draftId', '==', draftId)
export const deletionGatesForDraftQuery = (draftId: string) => adminDb.collection(EVENT_DELETION_GATES).where('eventId', '==', draftId)
/** F-05b — the draft's activation order, which carries the draft-deletion record (`draftDeletedAt`). */
export const activationOrderRef = (draftId: string) => adminDb.collection(LICENSE_ORDERS_COLLECTION).doc(`lic_${draftId}`)
/** F-05b — the draft is gone AND its own activation order records that the draft-deletion route removed it. */
export const draftDeletionRecorded = (draftExists: boolean, order: Record<string, unknown> | undefined, organizerUid: string) =>
  !draftExists && !!order && order.organizerUid === organizerUid && order.draftDeletedAt != null

/**
 * Reads the draft, its bound events and its deletion gates — inside `txn` when given (every read joins the
 * transaction's read set) — and returns the stage, the owned live event ids and the deletion state (diagnostics).
 */
export async function readDraftCommerceStage(
  draftId: string, organizerUid: string, txn?: FirebaseFirestore.Transaction,
): Promise<{ stage: DraftCommerceStage; liveEventIds: string[]; deletion: 'in_progress' | 'completed' | null; draftMissing: boolean }> {
  const ref = draftDocRef(organizerUid, draftId)
  const [draftSnap, eventsSnap, gatesSnap, orderSnap] = txn
    ? [await txn.get(ref), await txn.get(eventsForDraftQuery(draftId)), await txn.get(deletionGatesForDraftQuery(draftId)), await txn.get(activationOrderRef(draftId))]
    : await Promise.all([ref.get(), eventsForDraftQuery(draftId).get(), deletionGatesForDraftQuery(draftId).get(), activationOrderRef(draftId).get()])
  const liveEventIds = eventsSnap.docs.filter(d => d.get('uid') === organizerUid).map(d => d.id)
  const states = gatesSnap.docs.filter(d => d.get('organizerUid') === organizerUid).map(d => deletionGateState(d.data()))
  const deletion = states.includes('in_progress') ? 'in_progress'
    : states.includes('completed') || draftDeletionRecorded(draftSnap.exists, orderSnap.exists ? orderSnap.data() : undefined, organizerUid) ? 'completed' : null
  const draft = draftSnap.exists ? draftSnap.data() as Record<string, unknown> : undefined
  const stage = draftCommerceStage(draft, liveEventIds.length, deletion !== null)
  return { stage, liveEventIds, deletion, draftMissing: stage === 'deleted' && deletion === null }
}

/** The refusal the draft purchase route gives a previously submitted event (stable wording). */
export const DRAFT_ALREADY_SUBMITTED_MESSAGE = 'This event has already been submitted. Change its capacity or buy services from the event dashboard.'
