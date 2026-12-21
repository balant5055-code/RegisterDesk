// RD-E360-P3 · Super Admin attendee management — the event-scoped server reader. Server-only.
//
// ═══ SCOPE ═══════════════════════════════════════════════════════════════════════════════════
// Every read is pinned to ONE event: the owner comes from `events/{slug}.uid` (never the caller), every
// registration query carries `organizerUid == owner AND eventSlug == slug`, and every point read or cursor is
// re-checked against both before it is used. A registration of another event answers exactly like a missing
// one (null → 404), so ids cannot be probed across events.
//
// ═══ COST ════════════════════════════════════════════════════════════════════════════════════
// A directory page is ONE query of `limit + 1` documents on an existing composite index. Counts come from the
// `registrationCounters/{slug}` document (one read) — never from reading registrations. A filter the existing
// indexes cannot combine is applied in memory over a BOUNDED scan (SCAN_CAP) with a resumable cursor, exactly
// as the organizer directory does for "not checked in". Free-text search scans at most SEARCH_SCAN_CAP rows.
// The drawer is one point read plus six bounded, registration-scoped queries. Nothing polls.
//
// ═══ PRIVACY ═════════════════════════════════════════════════════════════════════════════════
// Nothing returned here carries an unmasked email, phone, ticket code, sensitive form answer or document
// name — except `revealAttendee`, which writes its audit row FIRST and returns nothing when that write fails.
// Money (amounts, gateway ids, refunds) is included only when the caller passes `financial: true`, which the
// routes derive from the existing financialGuard (Super Admin), never from the request.

import { adminDb } from '@/lib/firebase/admin'
import { logAdminAction } from '@/lib/admin/audit'
import { getEventStats } from '@/lib/firebase/firestore/registrationCounters'
import { getCheckinHistory } from '@/lib/checkin/history'
import { resolveOperatorNames } from '@/lib/checkin/operators'
import { classifySearch, normalizeEmail, normalizeTicket, rowMatches, searchMeta, type TextSearchMeta } from '@/lib/registrations/search'
import { buildRegistrationExportColumns, buildRegistrationExportRow, registrationMatchesQuery, CUSTOM_FIELD_PREFIX, type RegistrationExportContext } from '@/lib/registrations/exportColumns'
import type { ReportColumn, ReportRow } from '@/lib/reports/types'
import { REFUND_REQUESTS } from '@/lib/refunds/refundRequests'
import { COLLECTIONS as CERT_COLLECTIONS } from '@/lib/certificates/constants'
import {
  attendeeRow, answerText, isoOf, maskEmail, maskPhone, maskTicketCode, maskedAnswer, maskExportRow,
  shortenExportReferences, filtersForAudit, SENSITIVE_FIELD_TYPES, HIDDEN_ANSWER, EXPORT_ROW_CAP,
  type AttendeeRow, type DirectoryFilters, type ExportContact,
} from '@/lib/admin/attendeePrivacy'

type Rec = Record<string, unknown>
type Snap = FirebaseFirestore.QueryDocumentSnapshot
const rec = (v: unknown): Rec => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : {})
const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null)
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)

export const ATTENDEE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/
/** In-memory filtering never reads more than this many registrations for one page. */
export const SCAN_CAP = 2_000
const SCAN_BATCH = 200
export const SEARCH_SCAN_CAP = 1_000
export const SEARCH_RESULT_CAP = 50
const HISTORY_CAP = 50
const LOG_CAP = 50
const CERT_CAP = 20
const REFUND_CAP = 20
const INTENT_CAP = 5

// ─── Event scope ──────────────────────────────────────────────────────────────────────────────

export interface FormFieldMeta { id: string; label: string; type: string }

export interface AttendeeScope {
  slug:      string
  owner:     string
  eventName: string
  form:      FormFieldMeta[]
  passes:    { id: string; name: string }[]
}

/** The event, its owner and its form — from the event document. One point read; null when absent. */
export async function attendeeScope(slug: string): Promise<AttendeeScope | null> {
  if (!ATTENDEE_ID_RE.test(slug)) return null
  const snap = await adminDb.collection('events').doc(slug).get()
  if (!snap.exists) return null
  const ev = snap.data() as Rec
  const owner = str(ev.uid)
  if (!owner) return null
  const form: FormFieldMeta[] = []
  for (const section of (rec(ev.registrationForm).sections as unknown[] | undefined) ?? []) {
    for (const f of (rec(section).fields as unknown[] | undefined) ?? []) {
      const r = rec(f)
      const id = str(r.id)
      if (id) form.push({ id, label: str(r.label) ?? id, type: str(r.type) ?? 'text' })
    }
  }
  const passes = ((rec(ev.pricing).passes as unknown[] | undefined) ?? [])
    .map(p => rec(p)).filter(p => str(p.id)).map(p => ({ id: p.id as string, name: str(p.name) ?? (p.id as string) }))
  return { slug, owner, eventName: str(rec(rec(ev.eventDetails).info).name) ?? slug, form, passes }
}

const scoped = (scope: AttendeeScope) => adminDb.collection('registrations')
  .where('organizerUid', '==', scope.owner)
  .where('eventSlug', '==', scope.slug)

const inScope = (d: Rec | undefined, scope: AttendeeScope) => !!d && d.organizerUid === scope.owner && d.eventSlug === scope.slug

// ─── Directory ────────────────────────────────────────────────────────────────────────────────

export interface DirectoryCounts {
  /** From the registration counter; null when the event has none yet (never computed by reading registrations). */
  total: number | null; confirmed: number | null; pending: number | null; cancelled: number | null
  rejected: number | null; checkedIn: number | null; complete: boolean
}

export interface DirectoryPage {
  rows:       AttendeeRow[]
  nextCursor: string | null
  /** Documents read to build this page — the honest cost figure the UI and tests show. */
  scanned:    number
  /** An in-memory filter stopped at SCAN_CAP before the page filled; `nextCursor` resumes it. */
  scanCapped: boolean
  mode:       'page' | 'search'
  search:     (TextSearchMeta & { kind: string }) | null
}

/** Which ONE equality the query uses (each has an (organizerUid, eventSlug, field, registeredAt) index); the rest run in memory. */
export function primaryFilter(f: DirectoryFilters): { field: string; value: unknown } | null {
  if (f.status) return { field: 'status', value: f.status }
  if (f.payment) return { field: 'paymentStatus', value: f.payment }
  if (f.passId) return { field: 'passId', value: f.passId }
  if (f.checkin === 'yes') return { field: 'checkedIn', value: true }
  return null
}

/** The filters the query did NOT apply, checked in memory. */
export function matchesRest(d: Rec, f: DirectoryFilters, primary: string | null): boolean {
  if (f.status && primary !== 'status' && d.status !== f.status) return false
  if (f.payment && primary !== 'paymentStatus' && d.paymentStatus !== f.payment) return false
  if (f.passId && primary !== 'passId' && d.passId !== f.passId) return false
  if (f.checkin === 'yes' && primary !== 'checkedIn' && d.checkedIn !== true) return false
  if (f.checkin === 'no' && d.checkedIn === true) return false
  return true
}

const searchable = (d: Rec) => {
  const a = rec(d.attendee)
  return {
    name: str(a.name) ?? '', email: str(a.email) ?? '', phone: str(a.phone),
    ticketCode: str(d.ticketCode), identifier: str(rec(d.identifier).value) ?? str(d.bibNumber),
  }
}

export class CursorError extends Error {}

/** One directory page or one search result set. Throws CursorError for a cursor outside this event. */
export async function listAttendees(scope: AttendeeScope, f: DirectoryFilters, cursor: string | null): Promise<DirectoryPage> {
  if (f.q && f.q.length >= 2) return searchAttendees(scope, f)

  const primary = primaryFilter(f)
  let q: FirebaseFirestore.Query = scoped(scope)
  if (primary) q = q.where(primary.field, '==', primary.value)
  q = q.orderBy('registeredAt', 'desc')

  let after: FirebaseFirestore.DocumentSnapshot | null = null
  if (cursor) {
    if (!ATTENDEE_ID_RE.test(cursor)) throw new CursorError('Invalid cursor.')
    const c = await adminDb.collection('registrations').doc(cursor).get()
    if (!c.exists || !inScope(c.data(), scope)) throw new CursorError('Invalid cursor.')
    after = c
  }

  const needsMemory = (f.status ? 1 : 0) + (f.payment ? 1 : 0) + (f.passId ? 1 : 0) + (f.checkin ? 1 : 0) - (primary ? 1 : 0) > 0
  if (!needsMemory) {
    const snap = await (after ? q.startAfter(after) : q).limit(f.limit + 1).get()
    const docs = snap.docs.slice(0, f.limit)
    return {
      rows: docs.map(d => attendeeRow(d.id, d.data())),
      nextCursor: snap.size > f.limit ? docs[docs.length - 1].id : null,
      scanned: snap.size + (cursor ? 1 : 0), scanCapped: false, mode: 'page', search: null,
    }
  }

  // Bounded in-memory pass. The cursor is the last document SCANNED, so the next page resumes where this
  // one stopped — whether it stopped because the page filled or because the scan cap was reached.
  const rows: AttendeeRow[] = []
  let read = 0, last: Snap | null = null, exhausted = false, full = false
  scan: while (read < SCAN_CAP) {
    const want = Math.min(SCAN_BATCH, SCAN_CAP - read)
    const base: FirebaseFirestore.Query = last ? q.startAfter(last) : after ? q.startAfter(after) : q
    const snap = await base.limit(want).get()
    read += snap.size
    for (const d of snap.docs) {
      last = d
      if (matchesRest(d.data(), f, primary?.field ?? null)) rows.push(attendeeRow(d.id, d.data()))
      if (rows.length >= f.limit) { full = true; break scan }
    }
    if (snap.size < want) { exhausted = true; break }
  }
  return {
    rows, nextCursor: exhausted || !last ? null : last.id, scanned: read + (cursor ? 1 : 0),
    scanCapped: !exhausted && !full, mode: 'page', search: null,
  }
}

async function searchAttendees(scope: AttendeeScope, f: DirectoryFilters): Promise<DirectoryPage> {
  const term = (f.q ?? '').slice(0, 120)
  const kind = classifySearch(term)
  const finish = (docs: Snap[], scanned: number, meta: TextSearchMeta | null): DirectoryPage => {
    const hits = docs.filter(d => inScope(d.data(), scope) && matchesRest(d.data(), f, null))
    return {
      rows: hits.slice(0, SEARCH_RESULT_CAP).map(d => attendeeRow(d.id, d.data())),
      nextCursor: null, scanned, scanCapped: meta?.truncated ?? false, mode: 'search',
      search: { kind, ...(meta ?? searchMeta(scanned, scanned || 1, hits.length, SEARCH_RESULT_CAP)), truncated: meta?.truncated ?? false },
    }
  }
  // Exact, indexed lookups first — each scoped to this event, then re-checked for the owner.
  if (kind === 'email') {
    const s = await adminDb.collection('registrations').where('eventSlug', '==', scope.slug).where('attendee.email', '==', normalizeEmail(term)).limit(SEARCH_RESULT_CAP).get()
    return finish(s.docs, s.size, null)
  }
  if (kind === 'ticket') {
    const s = await adminDb.collection('registrations').where('ticketCode', '==', normalizeTicket(term)).limit(5).get()
    const hits = s.docs.filter(d => inScope(d.data(), scope))
    if (hits.length) return finish(hits, s.size, null)
  }
  if (kind === 'phone') {
    const s = await adminDb.collection('registrations').where('eventSlug', '==', scope.slug).where('attendee.phone', '==', term.trim()).limit(SEARCH_RESULT_CAP).get()
    if (!s.empty) return finish(s.docs, s.size, null)
  }
  // Free text: one bounded scan of this event's newest registrations.
  const s = await scoped(scope).orderBy('registeredAt', 'desc').limit(SEARCH_SCAN_CAP).get()
  const hits = s.docs.filter(d => rowMatches(searchable(d.data()), term))
  const matched = hits.filter(d => matchesRest(d.data(), f, null))
  return finish(matched, s.size, searchMeta(s.size, SEARCH_SCAN_CAP, matched.length, SEARCH_RESULT_CAP))
}

/** Counts from the registration counter — one document read. */
export async function directoryCounts(slug: string): Promise<DirectoryCounts> {
  const { counter, complete } = await getEventStats(slug)
  if (!counter) return { total: null, confirmed: null, pending: null, cancelled: null, rejected: null, checkedIn: null, complete: false }
  const n = (v: unknown) => num(v) ?? 0
  const confirmed = n(counter.totalCount)
  const pending = n(counter.pendingCount), cancelled = n(counter.cancelledCount), rejected = n(counter.rejectedCount)
  return {
    total: complete ? confirmed + pending + cancelled + rejected : null,
    confirmed, pending: complete ? pending : null, cancelled: complete ? cancelled : null, rejected: complete ? rejected : null,
    checkedIn: n(counter.checkedInCount), complete,
  }
}

// ─── Detail ───────────────────────────────────────────────────────────────────────────────────

export interface FormAnswerView { fieldId: string; label: string; type: string; value: string; masked: boolean }
export interface DocumentView { uploadId: string; fieldLabel: string; mimeType: string; size: number | null; uploadedAt: string | null; filename: string }
export interface DeliveryView { id: string; channel: 'email' | 'whatsapp'; template: string; status: string; deliveryStatus: string | null; at: string | null; deliveredAt: string | null; readAt: string | null; failedAt: string | null; error: string | null }
export interface CheckinView { id: string; action: string; method: string; at: string | null; operator: string | null; reason: string | null; member: string | null }
export interface CertificateView { certificateId: string; type: string | null; status: string | null; generatedAt: string | null; emailStatus: string | null; emailedAt: string | null; whatsappStatus: string | null; whatsappAt: string | null; downloads: number; revokedAt: string | null; revokeReason: string | null; history: { status: string; at: string | null }[] }
export interface PaymentView {
  amountPaise: number | null; originalPaise: number | null; discountPaise: number | null; couponCode: string | null
  provider: string | null; method: string | null; paymentRef: string | null; paidAt: string | null
  refundedPaise: number | null; refundedAt: string | null
  intents: { ref: string; provider: string | null; status: string | null; amountPaise: number | null; createdAt: string | null }[]
  refunds: { ref: string; amountPaise: number | null; status: string | null; origin: string | null; createdAt: string | null; processedAt: string | null }[]
  requests: { ref: string; status: string | null; requestedPaise: number | null; createdAt: string | null }[]
}

export interface AttendeeDetail {
  row:        AttendeeRow
  registration: { source: string | null; registeredAt: string | null; updatedAt: string | null; signedIn: boolean; waiver: string | null; selectedSessions: string[]; company: string | null; designation: string | null }
  ticket:     { ticketCode: string | null; qrIssued: boolean; qrGeneratedAt: string | null; whatsappQrFormat: string | null; emailStatus: string | null; emailSentAt: string | null; whatsappStatus: string | null; whatsappSentAt: string | null }
  answers:    FormAnswerView[]
  documents:  DocumentView[]
  checkins:   CheckinView[]
  deliveries: DeliveryView[]
  deliveriesTruncated: boolean
  certificates: CertificateView[]
  /** Payment status is always shown; amounts, gateway references and refunds only to a Super Admin. */
  paymentStatus: string | null
  payment:    PaymentView | null
}

/** The last four characters of a gateway reference — enough to match a dashboard, not to act on it. */
export const refTail = (v: unknown): string | null => { const s = str(v); return s ? `…${s.slice(-4)}` : null }

function answersOf(d: Rec, scope: AttendeeScope, reveal: boolean): FormAnswerView[] {
  const responses = rec(rec(d.attendee).formResponses)
  const out: FormAnswerView[] = []
  const seen = new Set<string>()
  for (const f of scope.form) {
    if (!(f.id in responses)) continue
    seen.add(f.id)
    const v = responses[f.id]
    out.push(reveal ? { fieldId: f.id, label: f.label, type: f.type, value: answerText(v) || '—', masked: false }
      : { fieldId: f.id, label: f.label, type: f.type, ...maskedAnswer(f.type, v) })
  }
  // Answers to fields no longer on the form are still the attendee's data — shown, and masked the same way.
  for (const [id, v] of Object.entries(responses)) {
    if (seen.has(id)) continue
    out.push(reveal ? { fieldId: id, label: id, type: 'unknown', value: answerText(v) || '—', masked: false }
      : { fieldId: id, label: id, type: 'unknown', ...maskedAnswer(null, v) })
  }
  return out
}

function documentsOf(d: Rec, reveal: boolean): DocumentView[] {
  return ((Array.isArray(d.documents) ? d.documents : []) as unknown[]).map(x => {
    const r = rec(x)
    return {
      uploadId: str(r.uploadId) ?? '', fieldLabel: str(r.fieldLabel) ?? 'Document', mimeType: str(r.mimeType) ?? '',
      size: num(r.size), uploadedAt: isoOf(r.uploadedAt), filename: reveal ? (str(r.originalFilename) ?? '—') : HIDDEN_ANSWER,
    }
  })
}

/** The masked drawer. Null when the registration does not exist OR belongs to another event. */
export async function readAttendeeDetail(scope: AttendeeScope, registrationId: string, opts: { financial: boolean }): Promise<AttendeeDetail | null> {
  if (!ATTENDEE_ID_RE.test(registrationId)) return null
  const regRef = adminDb.collection('registrations').doc(registrationId)
  const snap = await regRef.get()
  const d = snap.data()
  if (!snap.exists || !inScope(d, scope)) return null
  const r = d as Rec

  const [history, logs, certs, intents, refunds, requests] = await Promise.all([
    getCheckinHistory(registrationId, HISTORY_CAP),
    adminDb.collection('emailLogs').where('registrationId', '==', registrationId).limit(LOG_CAP).get(),
    adminDb.collection(CERT_COLLECTIONS.CERTIFICATES).where('eventSlug', '==', scope.slug).where('registrationId', '==', registrationId).limit(CERT_CAP).get(),
    opts.financial ? adminDb.collection('paymentIntents').where('registrationId', '==', registrationId).limit(INTENT_CAP).get() : null,
    opts.financial ? adminDb.collection('registrationRefunds').where('registrationId', '==', registrationId).limit(REFUND_CAP).get() : null,
    opts.financial ? adminDb.collection(REFUND_REQUESTS).where('registrationId', '==', registrationId).orderBy('createdAtMs', 'desc').limit(REFUND_CAP).get() : null,
  ])

  const operatorUids = [...new Set(history.map(h => h.operatorUid).filter((u): u is string => !!u))].slice(0, 40)
  const names = operatorUids.length ? await resolveOperatorNames(operatorUids).catch(() => ({} as Record<string, string | null>)) : {}

  const ownLog = (x: Rec) => x.eventSlug === scope.slug && (!x.organizerUid || x.organizerUid === scope.owner)
  const deliveries: DeliveryView[] = logs.docs.filter(l => ownLog(l.data())).map((l): DeliveryView => {
    const x = l.data()
    return {
      id: l.id, channel: x.channel === 'whatsapp' ? 'whatsapp' : 'email', template: str(x.templateKey) ?? '—',
      status: str(x.status) ?? 'queued', deliveryStatus: str(x.waStatus) ?? (x.deliveryUnknown === true ? 'unknown' : null),
      at: isoOf(x.createdAt), deliveredAt: isoOf(x.deliveredAt), readAt: isoOf(x.readAt), failedAt: isoOf(x.failedAt),
      // A provider error can quote the recipient; only its first line, with contact details masked, is shown.
      error: str(x.error) ? scrubContact(String(x.error).split('\n')[0].slice(0, 200)) : null,
    }
  }).sort((a, b) => (b.at ?? '').localeCompare(a.at ?? ''))

  const certificates: CertificateView[] = certs.docs.filter(c => c.data().organizerUid === scope.owner).map(c => {
    const x = c.data()
    return {
      certificateId: str(x.certificateId) ?? c.id, type: str(x.certificateType), status: str(x.status),
      generatedAt: isoOf(x.generatedAt), emailStatus: str(x.emailStatus), emailedAt: isoOf(x.emailedAt),
      whatsappStatus: str(x.whatsappStatus), whatsappAt: isoOf(x.whatsappAt),
      downloads: num(x.downloadCount) ?? 0, revokedAt: isoOf(x.revokedAt), revokeReason: str(x.revokeReason),
      history: ((Array.isArray(x.emailHistory) ? x.emailHistory : []) as unknown[]).slice(-10).map(h => ({ status: str(rec(h).status) ?? '—', at: isoOf(rec(h).at) })),
    }
  })

  const t = rec(r.ticket)
  let payment: PaymentView | null = null
  if (opts.financial) {
    const own = (x: Rec) => (!x.eventSlug || x.eventSlug === scope.slug) && (!x.organizerUid || x.organizerUid === scope.owner)
    payment = {
      amountPaise: num(r.amount), originalPaise: num(r.originalAmount), discountPaise: num(r.discountAmount), couponCode: str(r.couponCode),
      provider: str(r.paymentProvider), method: str(r.paymentMethod), paymentRef: refTail(r.paymentId), paidAt: isoOf(r.paidAt),
      refundedPaise: num(r.refundAmount), refundedAt: isoOf(r.refundedAt),
      intents: (intents?.docs ?? []).filter(i => own(i.data())).map(i => { const x = i.data(); return { ref: refTail(i.id) ?? '—', provider: str(x.provider), status: str(x.status), amountPaise: num(x.amount), createdAt: isoOf(x.createdAt) } }),
      refunds: (refunds?.docs ?? []).filter(i => own(i.data())).map(i => { const x = i.data(); return { ref: refTail(i.id) ?? '—', amountPaise: num(x.amountPaise), status: str(x.status), origin: str(x.origin), createdAt: isoOf(x.createdAt), processedAt: isoOf(x.processedAt) } }),
      requests: (requests?.docs ?? []).filter(i => own(i.data())).map(i => { const x = i.data(); return { ref: refTail(i.id) ?? '—', status: str(x.status), requestedPaise: num(x.requestedPaise), createdAt: num(x.createdAtMs) ? new Date(x.createdAtMs as number).toISOString() : isoOf(x.createdAt) } }),
    }
  }

  return {
    row: attendeeRow(snap.id, r),
    registration: {
      source: str(r.registrationSource), registeredAt: isoOf(r.registeredAt), updatedAt: isoOf(r.updatedAt), signedIn: !!str(r.uid),
      waiver: r.waiverRequired === true ? (r.waiverAccepted === false ? 'not accepted' : str(r.waiverAcceptedAt) ? 'accepted' : 'required') : null,
      selectedSessions: Array.isArray(r.selectedSessions) ? (r.selectedSessions as unknown[]).filter((s): s is string => typeof s === 'string').slice(0, 50) : [],
      company: str(r.companyName), designation: str(r.designation),
    },
    ticket: {
      ticketCode: maskTicketCode(r.ticketCode), qrIssued: !!str(t.qrValue), qrGeneratedAt: isoOf(t.qrGeneratedAt),
      whatsappQrFormat: str(rec(r.whatsappTicketQr).format), emailStatus: str(r.emailStatus), emailSentAt: isoOf(r.emailSentAt),
      whatsappStatus: str(r.whatsappStatus), whatsappSentAt: isoOf(r.whatsappSentAt),
    },
    answers: answersOf(r, scope, false),
    documents: documentsOf(r, false),
    checkins: history.map(h => ({
      id: h.id, action: h.action, method: h.method, at: isoOf(h.occurredAt),
      operator: h.operatorUid ? (names[h.operatorUid] ?? 'Team member') : h.operatorUnknown ? 'Unknown' : null,
      reason: h.reason ?? null, member: h.memberName ?? null,
    })),
    deliveries, deliveriesTruncated: logs.size >= LOG_CAP,
    certificates,
    paymentStatus: str(r.paymentStatus),
    payment,
  }
}

/** Masks anything that looks like an email address or a phone number inside free text. */
export function scrubContact(s: string): string {
  return s
    .replace(/[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']+/g, m => maskEmail(m) ?? '')
    .replace(/\+?\d[\d\s()-]{8,}\d/g, m => maskPhone(m) ?? '')
}

// ─── Reveal ───────────────────────────────────────────────────────────────────────────────────

export interface RevealedContact {
  email: string | null; phone: string | null; ticketCode: string | null
  answers: FormAnswerView[]; documents: DocumentView[]
}

export const REVEALED_FIELDS = ['email', 'phone', 'ticketCode', 'formAnswers', 'documentNames'] as const

export class AuditWriteError extends Error {}

/**
 * The ONLY path to unmasked contact data. Order is the contract: scope check → AUDIT ROW (awaited) → answer.
 * When the audit write fails nothing is returned (AuditWriteError → 503). Null for a registration outside
 * this event, before anything is written.
 */
export async function revealAttendee(scope: AttendeeScope, registrationId: string, adminUid: string, reason: string): Promise<RevealedContact | null> {
  if (!ATTENDEE_ID_RE.test(registrationId)) return null
  const snap = await adminDb.collection('registrations').doc(registrationId).get()
  const d = snap.data()
  if (!snap.exists || !inScope(d, scope)) return null
  try {
    await logAdminAction({
      adminUid, action: 'registration.pii_revealed', entityType: 'registration', entityId: registrationId, reason,
      metadata: { eventSlug: scope.slug, organizerUid: scope.owner, registrationId, fields: [...REVEALED_FIELDS] },
    })
  } catch (err) {
    console.error('[e360-attendees] reveal audit write failed', registrationId, err instanceof Error ? err.message : err)
    throw new AuditWriteError('audit')
  }
  const r = d as Rec
  const a = rec(r.attendee)
  return {
    email: str(a.email), phone: str(a.phone), ticketCode: str(r.ticketCode),
    answers: answersOf(r, scope, true).filter(x => {
      const f = scope.form.find(ff => ff.id === x.fieldId)
      return !f || SENSITIVE_FIELD_TYPES.includes(f.type) || maskedAnswer(f.type, rec(a.formResponses)[x.fieldId]).masked
    }),
    documents: documentsOf(r, true),
  }
}

// ─── Export ───────────────────────────────────────────────────────────────────────────────────

/** Columns that carry money or gateway references — removed from a non-Super-Admin export. */
export const FINANCIAL_EXPORT_KEYS = new Set(['amount', 'originalAmount', 'discountAmount', 'couponCode', 'paymentId', 'razorpayOrderId', 'paymentMethod', 'referenceNumber', 'refundStatus', 'refundAmount', 'refundId', 'refundedAt'])
const EXPORT_BATCH = 1_000
const OPERATOR_CHUNK = 40

export interface ExportBuild { columns: ReportColumn[]; rows: ReportRow[]; scanned: number; truncated: boolean }

/**
 * Build the export in memory (bounded by EXPORT_ROW_CAP), so its exact row count is known and audited
 * BEFORE any byte leaves the server. Same canonical columns and values as the organizer export.
 */
export async function buildAttendeeExport(scope: AttendeeScope, f: DirectoryFilters, opts: { contact: ExportContact; financial: boolean }): Promise<ExportBuild> {
  const fieldLabels: Record<string, string> = {}
  const fieldTypes: Record<string, string> = {}
  for (const ff of scope.form) { fieldLabels[ff.id] = ff.label; fieldTypes[ff.id] = ff.type }
  const columns = buildRegistrationExportColumns(fieldLabels).filter(c => opts.financial || !FINANCIAL_EXPORT_KEYS.has(c.key))
  const operatorNames: Record<string, string | null> = {}
  const ctx: RegistrationExportContext = { eventId: scope.slug, eventSlug: scope.slug, fieldLabels, operatorNames }

  const primary = primaryFilter(f)
  let q: FirebaseFirestore.Query = scoped(scope)
  if (primary) q = q.where(primary.field, '==', primary.value)
  q = q.orderBy('registeredAt', 'asc')

  const rows: ReportRow[] = []
  let cursor: Snap | undefined, scanned = 0, truncated = false
  for (;;) {
    const snap = await (cursor ? q.startAfter(cursor) : q).limit(EXPORT_BATCH).get()
    scanned += snap.size
    if (snap.empty) break
    const fresh = [...new Set(snap.docs.map(x => x.data().checkedInBy).filter((u): u is string => typeof u === 'string' && !!u && !(u in operatorNames)))]
    for (let i = 0; i < fresh.length; i += OPERATOR_CHUNK) {
      const chunk = fresh.slice(i, i + OPERATOR_CHUNK)
      const names = await resolveOperatorNames(chunk).catch(() => ({} as Record<string, string | null>))
      for (const u of chunk) operatorNames[u] = names[u] ?? null
    }
    for (const doc of snap.docs) {
      const raw: Rec = { ...doc.data(), id: doc.id }
      if (!matchesRest(raw, f, primary?.field ?? null)) continue
      if (f.q && !registrationMatchesQuery(raw, f.q)) continue
      if (rows.length >= EXPORT_ROW_CAP) { truncated = true; break }
      const row = buildRegistrationExportRow(raw, ctx)
      const kept: ReportRow = {}
      for (const c of columns) kept[c.key] = row[c.key] ?? null
      const short = shortenExportReferences(kept)
      rows.push((opts.contact === 'full' ? short : maskExportRow(short, fieldTypes, CUSTOM_FIELD_PREFIX, scrubContact)) as ReportRow)
    }
    if (truncated || snap.size < EXPORT_BATCH) break
    cursor = snap.docs[snap.docs.length - 1]
  }
  return { columns, rows, scanned, truncated }
}

/** What an export audit row records — filters (never the search text), counts, format; never the content. */
export function exportAuditMetadata(scope: AttendeeScope, f: DirectoryFilters, x: { format: string; contact: ExportContact; financial: boolean; rows: number; scanned: number; truncated: boolean; completed: boolean; filename: string }) {
  return {
    eventSlug: scope.slug, organizerUid: scope.owner, filters: filtersForAudit(f),
    format: x.format, contact: x.contact, financialColumns: x.financial,
    rowCount: x.rows, scanned: x.scanned, truncated: x.truncated, completed: x.completed, filename: x.filename,
  }
}
