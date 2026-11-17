// M2-4 / M2-5 — the ONE server-side reader of attendee-visible refund records, for a registration (detail page) or a
// page of registrations (list). Callers MUST pass only registration ids whose ownership they have already verified
// (the M2-1 email check, or the list's own owner-filtered query). Equality / `in` filters only (no composite index).
//
// A failed or capped read returns null for the affected registrations — the caller then says "unavailable", never
// "no refunds" — and is logged server-side with the area, an internal registration id (detail only) and the error
// NAME: never an attendee email, refund / payment / order id, bank detail, UTR, gateway payload or error message.

import { adminDb } from '@/lib/firebase/admin'
import { attendeeRefundHistory, type AttendeeRefundEntry, type GatewayRefundInput, type ManualRefundInput } from '@/lib/attendee/refundHistory'

/** The refund collections (pinned to lib/refunds/registrationRefunds + manualRefundRules by tests). */
export const ATTENDEE_GATEWAY_REFUNDS_COLLECTION = 'registrationRefunds'
export const ATTENDEE_MANUAL_REFUNDS_COLLECTION  = 'manualRegistrationRefunds'
/** Refunds are low-cardinality per registration; the cap only keeps a read bounded. */
export const ATTENDEE_REFUND_HISTORY_CAP = 50
/** Firestore `in` accepts at most 30 values. */
const IN_CHUNK = 30

type Raw = { id: string } & Record<string, unknown>

function logFailure(scope: 'detail' | 'list', reason: 'read_failed' | 'capped', registrationId: string | null, err?: unknown): void {
  console.error('[attendee/refund-history] unavailable', {
    scope, reason, ...(registrationId ? { registrationId } : {}),
    ...(err !== undefined ? { error: err instanceof Error ? err.name : 'unknown' } : {}),
  })
}

/** ONE owned registration's refund history; null when it could not be read in full (logged). */
export async function readAttendeeRefundHistory(registrationId: string): Promise<AttendeeRefundEntry[] | null> {
  try {
    const [gw, manual] = await Promise.all([
      adminDb.collection(ATTENDEE_GATEWAY_REFUNDS_COLLECTION).where('registrationId', '==', registrationId).limit(ATTENDEE_REFUND_HISTORY_CAP + 1).get(),
      adminDb.collection(ATTENDEE_MANUAL_REFUNDS_COLLECTION).where('registrationId', '==', registrationId).limit(ATTENDEE_REFUND_HISTORY_CAP + 1).get(),
    ])
    if (gw.size > ATTENDEE_REFUND_HISTORY_CAP || manual.size > ATTENDEE_REFUND_HISTORY_CAP) { logFailure('detail', 'capped', registrationId); return null }
    return attendeeRefundHistory(gw.docs.map(d => ({ id: d.id, ...d.data() }) as GatewayRefundInput), manual.docs.map(d => ({ id: d.id, ...d.data() }) as ManualRefundInput))
  } catch (err) {
    logFailure('detail', 'read_failed', registrationId, err)
    return null
  }
}

/**
 * A PAGE of owned registrations' refund histories, batched (`in`, ≤ 30 ids a query) — one map entry per id; an id
 * whose records could not be read in full maps to null. A whole failed read returns null for every id (logged once).
 */
export async function readAttendeeRefundHistories(registrationIds: string[]): Promise<Map<string, AttendeeRefundEntry[] | null>> {
  const ids = [...new Set(registrationIds.filter(id => typeof id === 'string' && id))]
  const out = new Map<string, AttendeeRefundEntry[] | null>()
  if (ids.length === 0) return out
  try {
    const chunks: string[][] = []
    for (let i = 0; i < ids.length; i += IN_CHUNK) chunks.push(ids.slice(i, i + IN_CHUNK))
    const perChunkCap = IN_CHUNK * ATTENDEE_REFUND_HISTORY_CAP
    const reads = await Promise.all(chunks.flatMap(chunk => [
      adminDb.collection(ATTENDEE_GATEWAY_REFUNDS_COLLECTION).where('registrationId', 'in', chunk).limit(perChunkCap + 1).get(),
      adminDb.collection(ATTENDEE_MANUAL_REFUNDS_COLLECTION).where('registrationId', 'in', chunk).limit(perChunkCap + 1).get(),
    ]))
    if (reads.some(r => r.size > perChunkCap)) { logFailure('list', 'capped', null); for (const id of ids) out.set(id, null); return out }
    const gw = new Map<string, Raw[]>(), manual = new Map<string, Raw[]>()
    reads.forEach((snap, i) => {
      const target = i % 2 === 0 ? gw : manual
      for (const d of snap.docs) {
        const regId = d.get('registrationId')
        if (typeof regId !== 'string') continue
        const list = target.get(regId) ?? []
        list.push({ id: d.id, ...d.data() })
        target.set(regId, list)
      }
    })
    for (const id of ids) {
      const g = gw.get(id) ?? [], m = manual.get(id) ?? []
      if (g.length > ATTENDEE_REFUND_HISTORY_CAP || m.length > ATTENDEE_REFUND_HISTORY_CAP) { out.set(id, null); continue }
      out.set(id, attendeeRefundHistory(g as GatewayRefundInput[], m as ManualRefundInput[]))
    }
    return out
  } catch (err) {
    logFailure('list', 'read_failed', null, err)
    for (const id of ids) out.set(id, null)
    return out
  }
}
