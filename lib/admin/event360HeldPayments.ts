// RD-E360-P7 · the hold records behind Event 360's payments. Server-only, READ ONLY (document-id point reads).
//
// The verdict itself is lib/payments/heldPayment · heldPaymentPhase — the rule the attendee's page uses. It needs the
// payment intent AND its hold record; this reads the missing half for the rows a Finance list already loaded.
// Both functions THROW when they cannot read: the caller then reports an error — a payment is never called refunded, or
// still held, on a guess.

import { adminDb } from '@/lib/firebase/admin'

type Rec = Record<string, unknown>
export type IntentDoc = { id: string; data(): Rec }
/** order id → its hold record */
export type HoldsByOrder = Map<string, Rec>

const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null)
const CHUNK = 300

async function readAll(collection: 'failedRefunds' | 'paymentIntents', ids: string[]) {
  const out = []
  for (let i = 0; i < ids.length; i += CHUNK) {
    out.push(...await adminDb.getAll(...ids.slice(i, i + CHUNK).map(id => adminDb.collection(collection).doc(id))))
  }
  return out.filter(d => d.exists)
}

/**
 * The hold record of every intent that has one. Holds written before the intent carried a pointer are found by their
 * deterministic ids, as readHeldPaymentPhase finds them.
 */
export async function readHolds(intents: IntentDoc[]): Promise<HoldsByOrder> {
  const orderOf = new Map<string, string>()      // hold id → order id
  for (const d of intents) {
    const x = d.data()
    if (x.status === 'paid') continue
    const pointer = str((x.capturedHold as Rec | null | undefined)?.holdId)
    if (pointer) orderOf.set(pointer, d.id)
    else if (x.status === 'registration_failed' && !str(x.registrationId)) {
      for (const kind of ['settlement_hold', 'duplicate_hold']) orderOf.set(`${kind}_${d.id}`, d.id)
    }
  }
  const out: HoldsByOrder = new Map()
  for (const hold of await readAll('failedRefunds', [...orderOf.keys()])) {
    const order = orderOf.get(hold.id)!
    if (!out.has(order)) out.set(order, hold.data() as Rec)
  }
  return out
}

/** These orders' intents — this event's and this owner's only. */
export async function readEventIntents(orderIds: string[], s: { slug: string; owner: string }): Promise<Map<string, Rec>> {
  const docs = await readAll('paymentIntents', [...new Set(orderIds)])
  return new Map(docs.map(d => [d.id, d.data() as Rec] as const).filter(([, x]) => x.eventSlug === s.slug && x.organizerUid === s.owner))
}
