// P2.3 · WS2 — administrative CASE TRACKING for financial exceptions: the PURE rules (no Admin SDK).
//
// A case is METADATA about an exception — who is looking at it, what they found, what they are waiting for. It is
// stored apart from every financial record (financialExceptionCases/{caseId}) and NEVER changes, clears, suppresses or
// resolves one. In particular:
//   • there is NO "resolved" status — whether the exception is still reported is DERIVED from its authoritative source
//     every time a case is read (reported / no longer reported / unknown);
//   • "dismissed" closes the TRACKING CASE only (with a 3–500 character reason); the source keeps reporting the
//     exception for as long as it exists;
//   • one Super Admin may do all of it (RegisterDesk runs with ONE Super Admin — no two-person rule here); every
//     change is audited (finance.exception_*), staged in the same transaction, idempotent on its requestId.

export const CASE_STATUSES = ['open', 'investigating', 'awaiting_external', 'dismissed'] as const
export type CaseStatus = (typeof CASE_STATUSES)[number]
export const CASE_STATUS_LABEL: Record<CaseStatus, string> = { open: 'Open', investigating: 'Investigating', awaiting_external: 'Awaiting external confirmation', dismissed: 'Dismissed (tracking only)' }
export const CASE_ACTIONS = ['open', 'set_status', 'assign', 'note', 'evidence', 'dismiss', 'reopen'] as const
export type CaseAction = (typeof CASE_ACTIONS)[number]
export type CaseSource = 'reconciliation' | 'domain'
export type DerivedResolution = 'reported' | 'no_longer_reported' | 'unknown'

export const NOTE_MAX = 2_000
export const NOTES_CAP = 200
export const EVIDENCE_CAP = 50
export const HISTORY_CAP = 300
export const TITLE_MAX = 160
export const CASES_COLLECTION = 'financialExceptionCases'
export const CASE_PAGE_MAX = 100

const RECON_REF = /^[a-z_]{1,60}:[A-Za-z0-9_]{1,80}\/[A-Za-z0-9_:.@#-]{1,300}$/          // kind:collection/id (P2.1G)
const DOMAIN_REF = /^(disputes|ledger_reversals|hold_closures|payment_cases|refused_credits|refund_recovery):[A-Za-z0-9_:.@-]{1,300}$/
const REQUEST_ID = /^[A-Za-z0-9_-]{8,80}$/

/**
 * PURE — the case document id: deterministic from the source and the exception's own reference, so the same exception
 * can only ever have ONE case (a second "open" is the same case). '/' is not allowed in a document id → '~'.
 */
export function caseIdFor(source: CaseSource, ref: string): string | null {
  if (source === 'reconciliation' ? !RECON_REF.test(ref) : !DOMAIN_REF.test(ref)) return null
  const id = `${source === 'reconciliation' ? 'recon' : 'domain'}~${ref.replace(/\//g, '~')}`
  return id.length <= 420 && !id.startsWith('__') ? id : null
}

/** PURE — the listing key and record id of a domain reference ('payment_cases:order_1' → payment_cases, order_1). */
export function splitDomainRef(ref: string): { key: string; id: string } | null {
  const i = ref.indexOf(':')
  return i > 0 && DOMAIN_REF.test(ref) ? { key: ref.slice(0, i), id: ref.slice(i + 1) } : null
}

/**
 * PURE — the permitted transitions. Returns the new status (unchanged for note / evidence / assign), or why not.
 *   open                     — creates the case (an existing non-dismissed case: idempotent, unchanged)
 *   set_status               — open ⇄ investigating ⇄ awaiting_external (never to / from dismissed)
 *   dismiss                  — any tracked status → dismissed (reason required)
 *   reopen                   — dismissed → open (reason required)
 *   assign / note / evidence — no status change; not on a missing case (assign / evidence not on a dismissed one)
 */
export function transition(from: CaseStatus | null, action: CaseAction, to?: string): { ok: true; status: CaseStatus; created: boolean; noop?: boolean } | { ok: false; code: string; error: string } {
  if (action === 'open') {
    if (from === null) return { ok: true, status: 'open', created: true }
    if (from === 'dismissed') return { ok: false, code: 'CASE_DISMISSED', error: 'This case was dismissed — reopen it (with a reason) to track it again.' }
    return { ok: true, status: from, created: false, noop: true }
  }
  if (from === null) return { ok: false, code: 'CASE_NOT_FOUND', error: 'No case is tracked for this exception — open one first.' }
  switch (action) {
    case 'set_status': {
      if (to !== 'open' && to !== 'investigating' && to !== 'awaiting_external') return { ok: false, code: 'INVALID_STATUS', error: 'status must be open, investigating or awaiting_external (dismiss and reopen have their own actions; "resolved" is never set by hand).' }
      if (from === 'dismissed') return { ok: false, code: 'CASE_DISMISSED', error: 'Reopen the case first.' }
      return from === to ? { ok: true, status: from, created: false, noop: true } : { ok: true, status: to, created: false }
    }
    case 'dismiss': return from === 'dismissed' ? { ok: false, code: 'CASE_DISMISSED', error: 'The case is already dismissed.' } : { ok: true, status: 'dismissed', created: false }
    case 'reopen': return from !== 'dismissed' ? { ok: false, code: 'CASE_NOT_DISMISSED', error: 'Only a dismissed case can be reopened.' } : { ok: true, status: 'open', created: false }
    case 'assign': case 'evidence':
      return from === 'dismissed' ? { ok: false, code: 'CASE_DISMISSED', error: 'Reopen the case first.' } : { ok: true, status: from, created: false }
    case 'note': return { ok: true, status: from, created: false }
  }
  return { ok: false, code: 'INVALID_ACTION', error: 'Unknown action.' }
}

/** PURE — what the source says about the exception NOW (true = still reported, false = no longer, null = unknown). */
export function derivedResolution(reported: boolean | null | undefined): DerivedResolution {
  return reported === true ? 'reported' : reported === false ? 'no_longer_reported' : 'unknown'
}

export interface ParsedCaseAction {
  action: CaseAction
  source: CaseSource
  ref: string
  caseId: string
  requestId: string
  title: string | null
  to?: string
  assignee?: string | null
  text?: string
  evidence?: { kind: 'record' | 'external'; reference: string; label: string | null }
  reason?: string
}

/** PURE — validates a POST body (reason rules are the financial reason rule: trimmed, 3–500 characters). */
export function parseCaseAction(body: unknown): { ok: true; a: ParsedCaseAction } | { ok: false; field: string; error: string } {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>
  const action = b.action as CaseAction
  if (!(CASE_ACTIONS as readonly string[]).includes(String(action))) return { ok: false, field: 'action', error: `action must be one of: ${CASE_ACTIONS.join(', ')}.` }
  const source = b.source as CaseSource
  if (source !== 'reconciliation' && source !== 'domain') return { ok: false, field: 'source', error: 'source must be reconciliation or domain.' }
  const ref = typeof b.ref === 'string' ? b.ref.trim() : ''
  const caseId = caseIdFor(source, ref)
  if (!caseId) return { ok: false, field: 'ref', error: 'The exception reference is not valid.' }
  const requestId = typeof b.requestId === 'string' ? b.requestId : ''
  if (!REQUEST_ID.test(requestId)) return { ok: false, field: 'requestId', error: 'requestId must be 8–80 letters, digits, "_" or "-".' }
  const titleRaw = typeof b.title === 'string' ? b.title.trim() : ''
  const a: ParsedCaseAction = { action, source, ref, caseId, requestId, title: titleRaw ? titleRaw.slice(0, TITLE_MAX) : null }
  const reason = () => {
    const r = typeof b.reason === 'string' ? b.reason.trim() : ''
    return r.length >= 3 && r.length <= 500 ? r : null
  }
  switch (action) {
    case 'set_status': a.to = String(b.to ?? ''); break
    case 'assign': {
      if (b.assignee !== null && (typeof b.assignee !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(b.assignee))) return { ok: false, field: 'assignee', error: 'assignee must be a Super Admin uid or null.' }
      a.assignee = b.assignee as string | null; break
    }
    case 'note': {
      const t = typeof b.text === 'string' ? b.text.trim() : ''
      if (!t || t.length > NOTE_MAX) return { ok: false, field: 'text', error: `A note must be 1–${NOTE_MAX} characters.` }
      a.text = t; break
    }
    case 'evidence': {
      const e = (b.evidence && typeof b.evidence === 'object' ? b.evidence : {}) as Record<string, unknown>
      const kind = e.kind, refv = typeof e.reference === 'string' ? e.reference.trim() : ''
      const label = typeof e.label === 'string' && e.label.trim() ? e.label.trim().slice(0, TITLE_MAX) : null
      if (kind === 'record' && /^[A-Za-z][A-Za-z0-9_]{0,79}\/[A-Za-z0-9_:.@#-]{1,300}$/.test(refv)) a.evidence = { kind, reference: refv, label }
      else if (kind === 'external' && /^https:\/\/[^\s<>"']{4,300}$/.test(refv)) a.evidence = { kind, reference: refv, label }
      else return { ok: false, field: 'evidence', error: 'evidence must be { kind: "record", reference: "collection/documentId" } or { kind: "external", reference: "https://…" }.' }
      break
    }
    case 'dismiss': case 'reopen': {
      const r = reason()
      if (!r) return { ok: false, field: 'reason', error: 'A reason of 3–500 characters is required.' }
      a.reason = r; break
    }
  }
  return { ok: true, a }
}

/** PURE — the configured Super Admin uids (ADMIN_UIDS), for assignment (the same parsing as lib/admin/auth). */
export const superAdminUids = (raw: string | undefined): string[] => [...new Set((raw ?? '').split(',').map(u => u.trim()).filter(Boolean))]
