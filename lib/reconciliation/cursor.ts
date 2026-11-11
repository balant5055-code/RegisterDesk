// Durable resume cursors for the global reconcilers (Phase G.5 scalability).
// Server-only.
//
// Each reconciler processes a BOUNDED page of entities per run (ordered by document
// id) and records the last id it reached here. The next run resumes after that id,
// so the full set is covered across successive daily ticks instead of in one
// unbounded scan that would time out at thousands of events/organizers. When a page
// comes back short (end of the collection reached) the cursor is cleared so the next
// run wraps back to the start. The per-entity verification/repair logic is unchanged.

import { FieldValue } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'

const CURSORS = 'reconciliationCursors'

/** Read the saved resume cursor (last processed doc id) for a reconciler, or null
 *  to start from the beginning. Best-effort — a read failure just restarts the page. */
export async function readCursor(key: string): Promise<string | null> {
  try {
    const snap = await adminDb.collection(CURSORS).doc(key).get()
    const v = snap.exists ? (snap.data() as { after?: unknown }).after : null
    return typeof v === 'string' && v ? v : null
  } catch {
    return null
  }
}

/** Persist the resume cursor. `after = null` wraps back to the start next run.
 *  Best-effort — a write failure just re-covers the same page on the next run. */
/**
 * F-01 follow-up — ATOMIC compare-and-set: move the cursor from `expected` to `next` only if it still holds
 * `expected` (null = no cursor), in one transaction. False ⇒ another run moved it meanwhile (nothing written), so a
 * slow or overlapping run can never move a cursor backwards. A transaction failure also answers false.
 */
export async function compareAndSetCursor(key: string, expected: string | null, next: string | null): Promise<boolean> {
  const ref = adminDb.collection(CURSORS).doc(key)
  try {
    return await adminDb.runTransaction(async tx => {
      const snap = await tx.get(ref)
      const v = snap.exists ? (snap.data() as { after?: unknown }).after : null
      const current = typeof v === 'string' && v ? v : null
      if (current !== expected) return false
      tx.set(ref, { after: next ?? null, updatedAt: FieldValue.serverTimestamp() }, { merge: true })
      return true
    })
  } catch {
    return false
  }
}

export async function writeCursor(key: string, after: string | null): Promise<void> {
  try {
    await adminDb.collection(CURSORS).doc(key).set(
      { after: after ?? null, updatedAt: FieldValue.serverTimestamp() },
      { merge: true },
    )
  } catch {
    /* best-effort */
  }
}
