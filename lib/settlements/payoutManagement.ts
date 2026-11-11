// P2.1F · Payout Management — the READ-ONLY reads. Server-only. Writes nothing (pinned by a source-text test). The
// payout itself stays the existing workflow (organizer POST /api/organizer/settlements; Super Admin PATCH
// /api/admin/settlements/[id] — approve / reject / paid / review / transfer exception); nothing here moves money.
//
//   overview   — per-status count and Σ amount (settlementRequests; numeric completeness), the wallet balances
//                (organizerRevenueWallets available / reserved), the unresolved payouts, "failed" UNAVAILABLE (no such
//                state), and the reconciliation-exception summary.
//   queue      — settlementRequests, server-side filtered, cursor-paged; amounts at each stage (payoutAmounts).
//   detail     — nine sections for one payout, each read on its own request.
//   exceptions — request-level checks (bank reference, its reservation, the recorded confirmation, amounts, unresolved
//                states) and wallet-level checks (settled vs Σ paid, reserved vs Σ open reserved) — bounded scans.

import type { DocumentSnapshot, Query } from 'firebase-admin/firestore'
import { Timestamp } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { unavailableMetric, failedMetric, weakestState, type Metric, type MetricState } from '@/lib/finance/metric'
import { aggregateSumMetric } from '@/lib/finance/operationsOverview'
import { canonicalUtr, recordableUtr } from '@/lib/settlements/utr'
import { reconcileWalletBuckets } from '@/lib/reconciliation/wallets'
import { scanWholePaise, wholePaiseIssues } from '@/lib/settlements/payoutAmountQuality'
import {
  payoutAmounts, unresolvedOf, statusOf, maskReference, requestExceptions, walletExceptions, sortExceptions, intOrNull,
  STALE_APPROVAL_DAYS, type PayoutAmounts, type PayoutException, type PayoutStatus, type QueuePlan, type Unresolved, type Severity,
} from '@/lib/settlements/payoutManagementRules'

const REQUESTS = 'settlementRequests'
const WALLETS = 'organizerRevenueWallets'
const REFS = 'payoutTransferReferences'
const AUDIT = 'adminAuditLogs'
/** rows read by each exception scan (paid payouts, open payouts, wallets, paid audit rows); beyond: no verdict / lower bound */
export const EXCEPTION_SCAN_CAP = 2_000
type Doc = Record<string, unknown>
const now = () => new Date().toISOString()
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : null)
const rec = (v: unknown): Doc => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Doc) : {})
const iso = (v: unknown): string | null => { const t = v as { toMillis?: () => number } | null; return t && typeof t.toMillis === 'function' ? new Date(t.toMillis()).toISOString() : null }
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 240)
const maskEmail = (v: unknown): string | null => { const s = str(v); if (!s || !s.includes('@')) return null; const [u, d] = s.split('@'); return `${u.slice(0, 1)}${'•'.repeat(Math.max(1, Math.min(6, u.length - 1)))}@${d}` }

/**
 * Σ amountPaise over a payout query (aggregateSumMetric: count vs numeric-amount count) PLUS the whole-paise scan the
 * P2.1A totals use — a fractional amount, or a scan that hit its cap, makes the figure incomplete; a failed scan, failed.
 */
async function payoutSumMetric(basis: string, q: () => Query): Promise<Metric> {
  const [m, scan] = await Promise.all([
    aggregateSumMetric(basis, q, 'amountPaise'),
    (async () => { try { return await scanWholePaise(q()) } catch (err) { console.error('[payoutManagement] whole-paise scan failed:', err); return null } })(),
  ])
  if (m.state === 'failed') return m
  if (!scan) return failedMetric(basis, 'The whole-paise check of the amounts could not be read')
  const extra = wholePaiseIssues(scan, 'amountPaise')
  return extra.length ? { ...m, state: weakestState([m.state, 'incomplete']), issues: [...m.issues, ...extra] } : m
}

// ─── overview ─────────────────────────────────────────────────────────────────────────────────────────────────────

export interface Overview {
  calculatedAt: string
  walletAvailable: Metric
  walletReserved: Metric
  pending: Metric
  approved: Metric
  paid: Metric
  rejected: Metric
  failed: Metric
  reviewOpen: Metric
  exceptionPending: Metric
  staleApproved: Metric
  reconciliation: { state: MetricState; bySeverity: Record<Severity, number>; total: number; issues: string[]; calculatedAt: string } | { state: 'failed'; error: string }
}

export async function readOverview(nowMs = Date.now()): Promise<Overview> {
  const calculatedAt = new Date(nowMs).toISOString()
  const byStatus = (s: PayoutStatus, label: string) => payoutSumMetric(`${label}: settlementRequests status ${s} — count and Σ amountPaise`, () => adminDb.collection(REQUESTS).where('status', '==', s))
  const staleCut = Timestamp.fromMillis(nowMs - STALE_APPROVAL_DAYS * 86_400_000)
  const [walletAvailable, walletReserved, pending, approved, paid, rejected, reviewOpen, exceptionPending, staleApproved, exc] = await Promise.all([
    aggregateSumMetric('Organizer wallets: Σ availablePaise (balance-based — it INCLUDES the amounts reserved for open payouts)', () => adminDb.collection(WALLETS), 'availablePaise'),
    aggregateSumMetric('Organizer wallets: Σ inTransitPaise — the part of available reserved for open payout requests (absent = 0)', () => adminDb.collection(WALLETS), 'inTransitPaise', { optionalField: true }),
    byStatus('pending', 'Requested, awaiting approval'),
    byStatus('approved', 'Approved, awaiting a recorded transfer (the transfer happens outside RegisterDesk)'),
    byStatus('paid', 'Paid — a Super Admin recorded the transfer with a unique bank reference'),
    byStatus('rejected', 'Rejected / cancelled (the reservation released)'),
    payoutSumMetric('On hold for review — a refund left the payout unbacked (settlementRequests payoutReview.status open; the reservation released)', () => adminDb.collection(REQUESTS).where('payoutReview.status', '==', 'open')),
    payoutSumMetric('Transfer exceptions awaiting Super Admin approval (settlementRequests transferException.status pending_approval)', () => adminDb.collection(REQUESTS).where('transferException.status', '==', 'pending_approval')),
    payoutSumMetric(`Approved more than ${STALE_APPROVAL_DAYS} days ago with no transfer recorded (status approved, approvedAt older)`, () => adminDb.collection(REQUESTS).where('status', '==', 'approved').where('approvedAt', '<', staleCut)),
    readExceptions(nowMs).catch((err: unknown) => ({ ok: false as const, error: errText(err) })),
  ])
  const failed = unavailableMetric('Failed payouts', 'There is no "failed" payout state: an approved payout whose bank transfer failed is rejected (confirming no transfer was made) and counts under Rejected / cancelled.')
  const reconciliation: Overview['reconciliation'] = 'ok' in exc && exc.ok === false ? { state: 'failed', error: exc.error } : (() => {
    const e = exc as ExceptionsResult
    const bySeverity = { high: 0, medium: 0, low: 0 }
    for (const x of e.exceptions) bySeverity[x.severity]++
    return { state: e.state, bySeverity, total: e.exceptions.length, issues: e.issues, calculatedAt: e.calculatedAt }
  })()
  return { calculatedAt, walletAvailable, walletReserved, pending, approved, paid, rejected, failed, reviewOpen, exceptionPending, staleApproved, reconciliation }
}

// ─── queue ────────────────────────────────────────────────────────────────────────────────────────────────────────

export interface QueueRow {
  id: string
  organizer: { uid: string | null; name: string | null }
  status: PayoutStatus | 'unknown'
  amounts: PayoutAmounts
  requestedAt: string | null
  approvedAt: string | null
  paidAt: string | null
  updatedAt: string | null
  reference: string | null
  unresolved: Unresolved[]
  issues: string[]
}

export function queueQuery(p: QueuePlan): Query {
  let q: Query = adminDb.collection(REQUESTS)
  if (p.organizerUid) q = q.where('organizerUid', '==', p.organizerUid)
  if (p.status) q = q.where('status', '==', p.status)
  if (p.unresolved === 'review') q = q.where('payoutReview.status', '==', 'open')
  if (p.unresolved === 'exception') q = q.where('transferException.status', '==', 'pending_approval')
  if (p.fromMs !== null && p.toMs !== null) {
    q = q.where('requestedAt', '>=', Timestamp.fromMillis(p.fromMs)).where('requestedAt', '<', Timestamp.fromMillis(p.toMs))
  }
  if (p.minPaise !== null) q = q.where('amountPaise', '>=', p.minPaise)
  if (p.maxPaise !== null) q = q.where('amountPaise', '<=', p.maxPaise)
  return q.orderBy(p.sortField, 'desc')
}

async function namesOf(uids: string[]): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>()
  const ids = [...new Set(uids)].filter(u => /^[A-Za-z0-9_-]{1,128}$/.test(u))
  for (let i = 0; i < ids.length; i += 100) for (const s of await adminDb.getAll(...ids.slice(i, i + 100).map(u => adminDb.collection('users').doc(u)))) out.set(s.id, str(s.get('organizationName')) ?? str(s.get('name')))
  return out
}

const rowOf = (d: DocumentSnapshot, names: Map<string, string | null>, nowMs: number): QueueRow => {
  const data = d.data() as Doc
  const amounts = payoutAmounts(data)
  const issues: string[] = []
  if (amounts.requestedPaise === null) issues.push('Amount missing or not whole paise')
  if (statusOf(data) === 'unknown') issues.push('Unrecognised status')
  if (amounts.debitedSource === 'audit_only') issues.push('Recorded through a transfer exception — the wallet debit is in its audit row')
  const org = str(data.organizerUid)
  return {
    id: d.id, organizer: { uid: org, name: org ? names.get(org) ?? null : null }, status: statusOf(data), amounts,
    requestedAt: iso(data.requestedAt), approvedAt: iso(data.approvedAt), paidAt: iso(data.paidAt), updatedAt: iso(data.updatedAt) ?? iso(data.paidAt) ?? iso(data.approvedAt) ?? iso(data.requestedAt),
    reference: maskReference(data.utrNumber), unresolved: unresolvedOf(data, nowMs), issues,
  }
}

export type PageResult<T> = { ok: true; rows: T[]; nextCursor: string | null } | { ok: false; status: 400 | 500; error: string }

export async function readQueue(p: QueuePlan, nowMs = Date.now()): Promise<PageResult<QueueRow>> {
  try {
    let q = queueQuery(p)
    if (p.cursor) {
      const c = await adminDb.collection(REQUESTS).doc(p.cursor).get()
      if (!c.exists) return { ok: false, status: 400, error: 'Unknown cursor — reload the list.' }
      q = q.startAfter(c)
    }
    const snap = await q.limit(p.limit + 1).get()
    const docs = snap.docs.slice(0, p.limit)
    const names = await namesOf(docs.map(d => str(d.get('organizerUid'))).filter((x): x is string => !!x)).catch(() => new Map<string, string | null>())
    return { ok: true, rows: docs.map(d => rowOf(d, names, nowMs)), nextCursor: snap.size > p.limit ? docs[docs.length - 1].id : null }
  } catch (err) { console.error('[payoutManagement] queue failed:', err); return { ok: false, status: 500, error: errText(err) } }
}

// ─── detail (each section on its own request) ────────────────────────────────────────────────────────────────────

export const DETAIL_SECTIONS = ['request', 'organizer', 'wallet_points', 'amounts', 'transfer', 'closure', 'recovery', 'ledger', 'audit'] as const
export type DetailSectionKey = (typeof DETAIL_SECTIONS)[number]
export interface DetailSection { key: DetailSectionKey; state: MetricState; data: Doc | null; issues: string[]; basis: string; calculatedAt: string }
const section = (key: DetailSectionKey, basis: string, state: MetricState, data: Doc | null, issues: string[] = []): DetailSection => ({ key, state, data, issues, basis, calculatedAt: now() })

async function auditOf(id: string): Promise<Array<{ id: string; data: Doc }>> {
  const snap = await adminDb.collection(AUDIT).where('entityId', '==', id).orderBy('createdAt', 'desc').limit(51).get()
  return snap.docs.map(d => ({ id: d.id, data: d.data() as Doc }))
}

export async function readDetail(id: string, key: DetailSectionKey, nowMs = Date.now()): Promise<{ found: false } | { found: true; section: DetailSection }> {
  const snap = await adminDb.collection(REQUESTS).doc(id).get()
  if (!snap.exists) return { found: false }
  const d = snap.data() as Doc
  const org = str(d.organizerUid)
  try {
    switch (key) {
      case 'request': {
        const dest = rec(d.payoutDestination)
        return { found: true, section: section(key, 'settlementRequests/{id}', 'exact', {
          status: statusOf(d), requestedAt: iso(d.requestedAt), requestedBy: str(d.requestedBy), approvedAt: iso(d.approvedAt), approvedBy: str(d.approvedBy),
          paidAt: iso(d.paidAt), paidByAdmin: str(d.paidByAdmin) ?? str(d.paidBy), rejectedBy: str(d.rejectedBy), adminNote: str(d.adminNote),
          destination: { label: str(dest.label), method: str(dest.method), verifiedVersion: intOrNull(dest.verifiedVersion) },
          linkNote: 'A payout is paid from the organizer’s wallet balance — it is not linked to individual settlements or payments.',
        }) } }
      case 'organizer': {
        if (!org) return { found: true, section: section(key, 'users/{uid} · organizerRevenueWallets/{uid}', 'unavailable', null, ['The payout names no organizer']) }
        const [u, w] = await Promise.all([adminDb.collection('users').doc(org).get(), adminDb.collection(WALLETS).doc(org).get()])
        const wd = w.exists ? w.data() as Doc : null
        return { found: true, section: section(key, 'users/{uid} (identity) · organizerRevenueWallets/{uid} (balances NOW — not at the time of the payout)', 'exact', {
          uid: org, name: str(u.get('organizationName')) ?? str(u.get('name')), email: maskEmail(u.get('email')),
          walletNow: wd ? { availablePaise: intOrNull(wd.availablePaise), reservedPaise: intOrNull(wd.inTransitPaise ?? 0), pendingPaise: intOrNull(wd.pendingPaise), settledPaise: intOrNull(wd.settledPaise) } : null,
        }, wd ? [] : ['The organizer has no revenue wallet']) }
      }
      case 'wallet_points': {
        // ONLY balances the audit rows recorded at the time (before / after) — never reconstructed
        const rows = await auditOf(id)
        const points = rows.filter(r => r.data.before || r.data.after || rec(r.data.metadata).availablePaise !== undefined).map(r => ({
          at: iso(r.data.createdAt), action: str(r.data.action),
          before: Object.fromEntries(Object.entries(rec(r.data.before)).filter(([k]) => /Paise$/.test(k))),
          after: Object.fromEntries(Object.entries(rec(r.data.after)).filter(([k]) => /Paise$/.test(k))),
          recorded: Object.fromEntries(Object.entries(rec(r.data.metadata)).filter(([k, v]) => /Paise$/.test(k) && typeof v === 'number')),
        }))
        return { found: true, section: section(key, 'adminAuditLogs for this payout — the wallet balances each lifecycle step recorded (before / after); nothing reconstructed', rows.length > 50 ? 'lower_bound' : 'exact', { points },
          points.length ? [] : ['No lifecycle step of this payout recorded wallet balances']) }
      }
      case 'amounts':
        return { found: true, section: section(key, 'payoutAmounts (requested · reserved · debited · confirmed paid) from the request', payoutAmounts(d).requestedPaise === null ? 'incomplete' : 'exact', { ...payoutAmounts(d) }) }
      case 'transfer': {
        const raw = d.utrNumber, c = canonicalUtr(raw)
        const ref = c ? await adminDb.collection(REFS).doc(c).get() : null
        const paidRows = (await auditOf(id)).filter(r => r.data.action === 'settlement.paid')
        const m = rec(paidRows[0]?.data.metadata)
        const issues: string[] = []
        if (statusOf(d) === 'paid' && !c) issues.push('Paid with no usable bank reference')
        if (ref && (!ref.exists || ref.get('settlementId') !== id)) issues.push('The bank reference is not reserved to this payout')
        if (statusOf(d) === 'paid' && paidRows.length && m.transferConfirmed !== true) issues.push('The paid record carries no "transfer completed" confirmation')
        return { found: true, section: section(key, 'settlementRequests utrNumber · payoutTransferReferences/{UTR} · the settlement.paid audit row. An attestation — RegisterDesk never verifies a transfer with a bank.', issues.length ? 'incomplete' : 'exact', {
          reference: maskReference(raw), recordable: !!recordableUtr(raw), referenceReserved: ref ? ref.exists && ref.get('settlementId') === id : null,
          bankReference: maskReference(d.bankReference), paymentNotes: str(d.paymentNotes),
          confirmation: paidRows.length ? { at: iso(paidRows[0].data.createdAt), by: str(paidRows[0].data.adminUid), transferConfirmed: m.transferConfirmed === true, makerChecker: str(m.makerChecker) } : null,
        }, issues) }
      }
      case 'closure':
        return { found: true, section: section(key, 'settlementRequests status rejected — the reason recorded with it (adminNote / the rejection audit row)', 'exact', statusOf(d) === 'rejected'
          ? { rejected: true, rejectedBy: str(d.rejectedBy), note: str(d.adminNote), reasons: (await auditOf(id)).filter(r => r.data.action === 'settlement.rejected').map(r => ({ at: iso(r.data.createdAt), reason: str(r.data.reason), confirmNoTransfer: rec(r.data.metadata).confirmNoTransfer === true })) }
          : { rejected: false, note: 'There is no "failed" payout state — a failed transfer is recorded by rejecting the approved payout.' }) }
      case 'recovery': {
        const rv = rec(d.payoutReview), ex = rec(d.transferException)
        return { found: true, section: section(key, 'settlementRequests payoutReview (a refund left it unbacked) · transferException (+ its history). RegisterDesk never retries a transfer.', 'exact', {
          review: d.payoutReview ? { status: str(rv.status), reason: str(rv.reason), openedAt: iso(rv.openedAt), outcome: str(rv.outcome), resolvedAt: iso(rv.resolvedAt), resolvedBy: str(rv.resolvedBy), shortfallPaise: intOrNull(rv.shortfallPaise), clawbackId: str(rv.clawbackId), availableAtReviewPaise: intOrNull(rv.availableAtReviewPaise) } : null,
          transferException: d.transferException ? { status: str(ex.status), amountPaise: intOrNull(ex.amountPaise), reference: maskReference(ex.utrNumber), initiatedBy: str(ex.initiatedBy), initiatedAt: iso(ex.initiatedAt), approvedBy: str(ex.approvedBy), declinedBy: str(ex.declinedBy) } : null,
          exceptionHistory: Object.keys(rec(d.transferExceptionHistory)).length,
          unresolved: unresolvedOf(d, nowMs),
        }) } }
      case 'ledger': {
        const rv = rec(d.payoutReview)
        const claw = str(rv.clawbackId) ? await adminDb.collection('walletClawbacks').doc(str(rv.clawbackId)!).get() : null
        let recon: Doc | null = null, reconIssue: string | null = null
        if (org) {
          try {
            const w = await adminDb.collection(WALLETS).doc(org).get()
            if (w.exists) {
              const r = await reconcileWalletBuckets(org, w.data() as Parameters<typeof reconcileWalletBuckets>[1])
              recon = { buckets: r.buckets, inTransitExcessPaise: r.inTransitExcessPaise }
            }
          } catch (err) { reconIssue = `The wallet could not be reconciled (${errText(err)})` }
        }
        return { found: true, section: section(key, 'The revenue wallet keeps BALANCES, not entries — there is no per-payout ledger entry. Shown: the payout_shortfall clawback it created (if any) and the organizer wallet reconciled bucket by bucket against the authoritative records (read-only).', reconIssue ? 'incomplete' : 'exact', {
          ledgerEntries: null, ledgerNote: 'No wallet ledger entries exist for payouts — the wallet effect is recorded in the payout’s audit rows (Wallet at lifecycle points).',
          shortfallClawback: claw ? (claw.exists ? { id: claw.id, status: str(claw.get('status')), outstandingAmountPaise: intOrNull(claw.get('outstandingAmountPaise')) } : { id: claw.id, missing: true }) : null,
          walletReconciliation: recon,
        }, reconIssue ? [reconIssue] : []) }
      }
      case 'audit': {
        const rows = await auditOf(id)
        return { found: true, section: section(key, 'adminAuditLogs whose entity is this payout (newest first)', rows.length > 50 ? 'lower_bound' : 'exact', {
          entries: rows.slice(0, 50).map(r => ({ id: r.id, at: iso(r.data.createdAt), action: str(r.data.action), adminUid: str(r.data.adminUid), actorRole: str(r.data.actorRole), reason: str(r.data.reason) })),
        }) }
      }
    }
  } catch (err) {
    console.error('[payoutManagement] detail failed:', key, err)
    return { found: true, section: section(key, 'read failed', 'failed', null, [errText(err)]) }
  }
}

// ─── reconciliation exceptions ────────────────────────────────────────────────────────────────────────────────────

export interface ExceptionsResult { ok: true; state: 'exact' | 'lower_bound' | 'incomplete'; exceptions: PayoutException[]; issues: string[]; calculatedAt: string; scanCap: number }

export async function readExceptions(nowMs = Date.now()): Promise<ExceptionsResult> {
  const CAP = EXCEPTION_SCAN_CAP
  const [paidSnap, openSnap, walletSnap, auditSnap, rejectedSnap] = await Promise.all([
    adminDb.collection(REQUESTS).where('status', '==', 'paid').orderBy('paidAt', 'desc').limit(CAP + 1).get(),
    adminDb.collection(REQUESTS).where('status', 'in', ['pending', 'approved']).limit(CAP + 1).get(),
    adminDb.collection(WALLETS).limit(CAP + 1).get(),
    adminDb.collection(AUDIT).where('action', '==', 'settlement.paid').orderBy('createdAt', 'desc').limit(CAP * 2 + 1).get(),
    // rejected requests: only their amount's data quality is checked (no money moved — no wallet or liability check)
    adminDb.collection(REQUESTS).where('status', '==', 'rejected').select('status', 'amountPaise', 'organizerUid').limit(CAP + 1).get(),
  ])
  const issues: string[] = []
  const paidCapped = paidSnap.size > CAP, openCapped = openSnap.size > CAP, walletCapped = walletSnap.size > CAP, auditCapped = auditSnap.size > CAP * 2
  const rejectedCapped = rejectedSnap.size > CAP
  if (paidCapped) issues.push(`more than ${CAP} paid payouts — only the latest ${CAP} were checked; the wallet settled-total check is not run`)
  if (openCapped) issues.push(`more than ${CAP} open payouts — only ${CAP} were checked; the wallet reservation check is not run`)
  if (walletCapped) issues.push(`more than ${CAP} wallets — only ${CAP} were checked`)
  if (rejectedCapped) issues.push(`more than ${CAP} rejected payouts — only ${CAP} were checked for a malformed amount`)
  if (auditCapped) issues.push('older paid records’ confirmations were not read (no verdict for them)')
  const paid = paidSnap.docs.slice(0, CAP).map(d => ({ id: d.id, data: d.data() as Doc }))
  const open = openSnap.docs.slice(0, CAP).map(d => ({ id: d.id, data: d.data() as Doc }))
  const rejected = rejectedSnap.docs.slice(0, CAP).map(d => ({ id: d.id, data: d.data() as Doc }))

  // the reservation of each paid reference, and each paid payout's recorded confirmation
  const canon = [...new Set(paid.map(p => canonicalUtr(p.data.utrNumber)).filter((x): x is string => !!x && !!recordableUtr(x)))]
  const refs = new Map<string, { settlementId: string | null } | null>()
  for (let i = 0; i < canon.length; i += 100) for (const s of await adminDb.getAll(...canon.slice(i, i + 100).map(c => adminDb.collection(REFS).doc(c)))) refs.set(s.id, s.exists ? { settlementId: str(s.get('settlementId')) } : null)
  const confirmations = new Map<string, boolean | null>()
  for (const a of auditSnap.docs.slice(0, CAP * 2)) {
    const e = str(a.get('entityId')); if (!e) continue
    const c = rec(a.get('metadata')).transferConfirmed === true
    confirmations.set(e, (confirmations.get(e) ?? false) || c)
  }
  const exceptions: PayoutException[] = requestExceptions([...paid, ...open, ...rejected], nowMs, refs, confirmations, canonicalUtr, recordableUtr)

  // wallet-level: settled vs Σ paid, reserved vs Σ open reserved (no verdict when a scan was capped)
  const paidSum = new Map<string, number>(), openReserved = new Map<string, number>()
  for (const p of paid) { const o = str(p.data.organizerUid), a = intOrNull(p.data.amountPaise); if (o && a !== null) paidSum.set(o, (paidSum.get(o) ?? 0) + a) }
  for (const p of open) { const o = str(p.data.organizerUid), a = intOrNull(p.data.amountPaise); if (o && a !== null && p.data.reserved === true) openReserved.set(o, (openReserved.get(o) ?? 0) + a) }
  for (const w of walletSnap.docs.slice(0, CAP)) {
    exceptions.push(...walletExceptions(w.id, { settledPaise: w.get('settledPaise'), inTransitPaise: w.get('inTransitPaise') },
      paidCapped ? null : paidSum.get(w.id) ?? 0, openCapped ? null : openReserved.get(w.id) ?? 0))
  }
  return {
    ok: true, state: paidCapped || openCapped || walletCapped || rejectedCapped ? 'lower_bound' : auditCapped ? 'incomplete' : 'exact',
    exceptions: sortExceptions(exceptions), issues, calculatedAt: now(), scanCap: CAP,
  }
}

