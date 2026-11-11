// P2.3 · WS2 — administrative case tracking: the SERVER service. Its ONLY writes are the case document
// (financialExceptionCases/{caseId}) and its audit row (adminAuditLogs, staged in the SAME transaction). It never writes
// a financial record — pinned by a source-text test.
//
// Every action is ONE transaction:
//   1. reads the case and the action's audit row (deterministic id from caseId + requestId);
//      an existing audit row for the SAME action = an idempotent REPLAY (the case is returned, nothing changes);
//      for a DIFFERENT action = REQUEST_ID_REUSED (409);
//   2. for a domain case, re-reads its source record: "open" requires it to be an open exception NOW; every action
//      records whether it still was (lastSeenAt / lastObservedOpen);
//   3. applies the transition (caseRules.transition) and stages the audit row with create() — a concurrent duplicate
//      of the same request commits once.
// A reconciliation case's presence is checked by the caller (the computed P2.1G exceptions) — passed in as `reported`.

import { createHash } from 'node:crypto'
import { Timestamp, type DocumentSnapshot } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { stageAdminAudit } from '@/lib/admin/audit'
import type { AdminAuditAction } from '@/lib/admin/auditConstants'
import { LISTINGS, type ListingKey } from '@/lib/finance/exceptions/inboxRules'
import {
  transition, splitDomainRef, superAdminUids, CASES_COLLECTION, NOTES_CAP, EVIDENCE_CAP, HISTORY_CAP, CASE_PAGE_MAX,
  type CaseStatus, type ParsedCaseAction,
} from '@/lib/finance/exceptions/caseRules'

type Doc = Record<string, unknown>
const iso = (v: unknown): string | null => { const t = v as { toMillis?: () => number } | null; return t && typeof t.toMillis === 'function' ? new Date(t.toMillis()).toISOString() : null }

export interface CaseView {
  caseId: string; source: string; ref: string; sourceKey: string | null; record: { collection: string; id: string } | null; title: string | null
  status: CaseStatus; assignee: string | null
  notes: Array<{ id: string; at: string | null; by: string; text: string }>
  evidence: Array<{ id: string; at: string | null; by: string; kind: string; reference: string; label: string | null }>
  history: Array<{ at: string | null; by: string; action: string; from: string | null; to: string | null }>
  dismissal: { reason: string; by: string; at: string | null } | null
  firstSeenAt: string | null; lastSeenAt: string | null; lastObservedOpen: boolean | null
  createdAt: string | null; createdBy: string | null; updatedAt: string | null; version: number
}

export function toCaseView(id: string, d: Doc): CaseView {
  const arr = (v: unknown) => (Array.isArray(v) ? v as Doc[] : [])
  const dis = d.dismissal as Doc | null | undefined
  return {
    caseId: id, source: String(d.source ?? ''), ref: String(d.ref ?? ''), sourceKey: typeof d.sourceKey === 'string' ? d.sourceKey : null,
    record: d.record && typeof d.record === 'object' ? { collection: String((d.record as Doc).collection ?? ''), id: String((d.record as Doc).id ?? '') } : null,
    title: typeof d.title === 'string' ? d.title : null, status: d.status as CaseStatus, assignee: typeof d.assignee === 'string' ? d.assignee : null,
    notes: arr(d.notes).map(n => ({ id: String(n.id), at: iso(n.at), by: String(n.by), text: String(n.text) })),
    evidence: arr(d.evidence).map(e => ({ id: String(e.id), at: iso(e.at), by: String(e.by), kind: String(e.kind), reference: String(e.reference), label: typeof e.label === 'string' ? e.label : null })),
    history: arr(d.history).map(h => ({ at: iso(h.at), by: String(h.by), action: String(h.action), from: typeof h.from === 'string' ? h.from : null, to: typeof h.to === 'string' ? h.to : null })),
    dismissal: dis ? { reason: String(dis.reason ?? ''), by: String(dis.by ?? ''), at: iso(dis.at) } : null,
    firstSeenAt: iso(d.firstSeenAt), lastSeenAt: iso(d.lastSeenAt), lastObservedOpen: typeof d.lastObservedOpen === 'boolean' ? d.lastObservedOpen : null,
    createdAt: iso(d.createdAt), createdBy: typeof d.createdBy === 'string' ? d.createdBy : null, updatedAt: iso(d.updatedAt), version: typeof d.version === 'number' ? d.version : 0,
  }
}

const AUDIT_ACTION: Record<ParsedCaseAction['action'], AdminAuditAction> = {
  open: 'finance.exception_opened', set_status: 'finance.exception_status_changed', assign: 'finance.exception_assigned',
  note: 'finance.exception_note_added', evidence: 'finance.exception_evidence_added', dismiss: 'finance.exception_dismissed', reopen: 'finance.exception_reopened',
}
export const auditIdFor = (caseId: string, requestId: string) => `fexc_${createHash('sha256').update(caseId).digest('hex').slice(0, 24)}_${requestId}`

export type CaseResult = { ok: true; case: CaseView; replayed: boolean; changed: boolean } | { ok: false; status: number; code: string; error: string }

/**
 * Applies one case action. `reported`: for a reconciliation case, whether the computed exceptions report it now
 * (required true to OPEN one; ignored otherwise). Domain cases are checked here, against their source record.
 */
export async function applyCaseAction(adminUid: string, a: ParsedCaseAction, ctx: { reported?: boolean | null } = {}): Promise<CaseResult> {
  const caseRef = adminDb.collection(CASES_COLLECTION).doc(a.caseId)
  const auditRef = adminDb.collection('adminAuditLogs').doc(auditIdFor(a.caseId, a.requestId))
  const dom = a.source === 'domain' ? splitDomainRef(a.ref) : null
  if (a.source === 'domain' && !dom) return { ok: false, status: 400, code: 'INVALID_REF', error: 'The exception reference is not valid.' }
  if (a.action === 'assign' && a.assignee !== null && !superAdminUids(process.env.ADMIN_UIDS).includes(a.assignee!)) {
    return { ok: false, status: 400, code: 'ASSIGNEE_NOT_SUPER_ADMIN', error: 'A case can be assigned only to a configured Super Admin.' }
  }
  return adminDb.runTransaction<CaseResult>(async tx => {
    const reads: DocumentSnapshot[] = await tx.getAll(caseRef, auditRef, ...(dom ? [adminDb.collection(LISTINGS[dom.key as ListingKey].collection).doc(dom.id)] : []))
    const [caseSnap, auditSnap, srcSnap] = reads
    if (auditSnap.exists) {
      const m = (auditSnap.get('metadata') ?? {}) as Doc
      if (auditSnap.get('action') === AUDIT_ACTION[a.action] && m.caseId === a.caseId) return { ok: true, case: toCaseView(a.caseId, (caseSnap.data() ?? {}) as Doc), replayed: true, changed: false }
      return { ok: false, status: 409, code: 'REQUEST_ID_REUSED', error: 'This requestId was already used for a different action.' }
    }
    const cur = caseSnap.exists ? caseSnap.data() as Doc : null
    const from = cur ? cur.status as CaseStatus : null
    const t = transition(from, a.action, a.to)
    if (!t.ok) return { ok: false, status: t.code === 'CASE_NOT_FOUND' ? 404 : 409, code: t.code, error: t.error }
    // is the exception still reported by its source NOW?
    const open = dom ? (srcSnap?.exists ? LISTINGS[dom.key as ListingKey].open(srcSnap.data() as Doc) : null) : (ctx.reported ?? null)
    if (a.action === 'open' && t.created && open !== true) {
      return { ok: false, status: 409, code: 'NOT_AN_OPEN_EXCEPTION', error: 'Its source does not report this exception now — nothing to track.' }
    }
    if (t.noop) return { ok: true, case: toCaseView(a.caseId, cur!), replayed: false, changed: false }
    const now = Timestamp.now()
    const entry = (action: string, extra: Doc = {}) => ({ at: now, by: adminUid, action, from: from ?? null, to: t.status, requestId: a.requestId, ...extra })
    const capped = <T,>(xs: unknown, add: T, cap: number): T[] => [...(Array.isArray(xs) ? xs as T[] : []), add].slice(-cap)
    const base: Doc = cur ?? {
      caseId: a.caseId, source: a.source, ref: a.ref, sourceKey: dom ? dom.key : a.ref.split(':')[0] ?? null,
      record: dom ? { collection: LISTINGS[dom.key as ListingKey].collection, id: dom.id } : { collection: a.ref.slice(a.ref.indexOf(':') + 1, a.ref.indexOf('/')), id: a.ref.slice(a.ref.indexOf('/') + 1) },
      title: a.title, status: 'open', assignee: null, notes: [], evidence: [], history: [], dismissal: null,
      firstSeenAt: now, createdAt: now, createdBy: adminUid, version: 0,
    }
    const next: Doc = { ...base, status: t.status, updatedAt: now, version: (typeof base.version === 'number' ? base.version : 0) + 1 }
    if (open === true) { next.lastSeenAt = now; next.lastObservedOpen = true } else if (open === false) next.lastObservedOpen = false
    let detail: Doc = {}
    switch (a.action) {
      case 'open': next.history = capped(base.history, entry('opened'), HISTORY_CAP); break
      case 'set_status': next.history = capped(base.history, entry('status_changed'), HISTORY_CAP); break
      case 'assign': next.assignee = a.assignee ?? null; next.history = capped(base.history, entry('assigned', { assignee: a.assignee ?? null }), HISTORY_CAP); detail = { assignee: a.assignee ?? null }; break
      case 'note': {
        const note = { id: a.requestId, at: now, by: adminUid, text: a.text! }
        next.notes = capped(base.notes, note, NOTES_CAP); next.history = capped(base.history, entry('note_added'), HISTORY_CAP); detail = { noteLength: a.text!.length }; break
      }
      case 'evidence': {
        const ev = { id: a.requestId, at: now, by: adminUid, ...a.evidence! }
        next.evidence = capped(base.evidence, ev, EVIDENCE_CAP); next.history = capped(base.history, entry('evidence_added'), HISTORY_CAP); detail = { evidenceKind: a.evidence!.kind }; break
      }
      case 'dismiss': next.dismissal = { reason: a.reason!, by: adminUid, at: now }; next.history = capped(base.history, entry('dismissed'), HISTORY_CAP); break
      case 'reopen': next.dismissal = null; next.history = capped(base.history, entry('reopened'), HISTORY_CAP); break
    }
    tx.set(caseRef, next)
    stageAdminAudit(tx, {
      adminUid, actorRole: 'super_admin', action: AUDIT_ACTION[a.action], entityType: 'financial_exception', entityId: a.caseId,
      ...(a.reason ? { reason: a.reason } : {}),
      metadata: { caseId: a.caseId, source: a.source, ref: a.ref, from: from ?? null, to: t.status, requestId: a.requestId, sourceStillReported: open, ...detail },
    }, auditRef.id)
    return { ok: true, case: toCaseView(a.caseId, next), replayed: false, changed: true }
  })
}

export async function listCases(o: { status: CaseStatus | null; cursor: string | null; limit: number }): Promise<{ ok: true; rows: CaseView[]; nextCursor: string | null } | { ok: false; status: number; error: string }> {
  const limit = Math.min(Math.max(o.limit, 1), CASE_PAGE_MAX)
  let q: FirebaseFirestore.Query = adminDb.collection(CASES_COLLECTION)
  if (o.status) q = q.where('status', '==', o.status)
  q = q.orderBy('updatedAt', 'desc')
  if (o.cursor) {
    const c = await adminDb.collection(CASES_COLLECTION).doc(o.cursor).get()
    if (!c.exists) return { ok: false, status: 400, error: 'Unknown cursor — reload the list.' }
    q = q.startAfter(c)
  }
  const snap = await q.limit(limit + 1).get()
  const docs = snap.docs.slice(0, limit)
  return { ok: true, rows: docs.map(d => toCaseView(d.id, d.data() as Doc)), nextCursor: snap.size > limit ? docs[docs.length - 1].id : null }
}

export async function getCases(ids: string[]): Promise<Map<string, CaseView>> {
  const out = new Map<string, CaseView>()
  const valid = [...new Set(ids)].filter(i => /^[A-Za-z0-9_:.@#~-]{1,420}$/.test(i) && !i.startsWith('__'))
  for (let i = 0; i < valid.length; i += 100) {
    for (const s of await adminDb.getAll(...valid.slice(i, i + 100).map(id => adminDb.collection(CASES_COLLECTION).doc(id)))) if (s.exists) out.set(s.id, toCaseView(s.id, s.data() as Doc))
  }
  return out
}

/** The audit trail of one case (adminAuditLogs by entityId — index (entityId, createdAt↓) exists). */
export async function caseAudit(caseId: string): Promise<Array<{ at: string | null; action: string; adminUid: string; reason: string | null }>> {
  const s = await adminDb.collection('adminAuditLogs').where('entityId', '==', caseId).orderBy('createdAt', 'desc').limit(50).get()
  return s.docs.map(d => ({ at: iso(d.get('createdAt')), action: String(d.get('action') ?? ''), adminUid: String(d.get('adminUid') ?? ''), reason: typeof d.get('reason') === 'string' ? d.get('reason') : null }))
}
