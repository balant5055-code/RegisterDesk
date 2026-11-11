// Financial remediation · Phase 0 — READ-ONLY sizing reports (REGISTERDESK_FINANCIAL_REMEDIATION_BLUEPRINT §9).
//
// Four reports that MEASURE the size of known gaps before any fix is designed in detail:
//   a. capacityAddonOrders     — capacity / add-on licence orders still `created` after a grace period
//                                (blueprint P2-1: a captured payment can remain unapplied)
//   b. orphanedCertificateUnits — certificate allowance units whose certificate was never created
//                                (blueprint P2-5)
//   c. legacyWalletBalances    — communication-wallet balances that can no longer be spent (P2-7)
//   d. retiredMediaCredits     — Media Credits purchases paid but not granted, refunds approved but
//                                not settled (audit W-6)
//   e. activationOrders        — F-05: ACTIVATION orders (`lic_<draftId>`, purpose 'purchase') still `created`
//                                after a grace period (a captured payment whose webhook was missed stays here;
//                                the service-orders-reconcile report asks the gateway, this report never does)
//   f. oversoldEvents          — F-06: events whose CONFIRMED + RESERVED registrations exceed the configured
//                                capacity (event-wide and per capped pass), counted from the registrations
//
// ═══ SAFETY ══════════════════════════════════════════════════════════════════
// • READS ONLY. This module never writes, deletes, refunds, allocates or transfers anything: it
//   uses query/document `get()`, `getAll()` and nothing else (pinned by
//   tests/unit/financialPhase0Reports.test.ts).
// • NO GATEWAY CALLS. Whether a `created` order was actually paid can only be known from Razorpay;
//   these reports never ask it. They classify from what RegisterDesk itself recorded and say so.
// • BOUNDED. Every scan pages in document-id order (`pageSize`) and stops at `maxDocs`, reporting
//   `truncated: true` rather than reading without limit.
// • SCOPED. `docIdPrefix` limits each scan to document ids starting with the prefix (used by the
//   isolated emulator tests; a full report omits it).
// The database is a parameter: the CLI (scripts/report-financial-phase0.ts) decides the target, and
// in Phase 0 it accepts ONLY the Firebase emulator.

import { FieldPath, type Firestore, type Query, type QueryDocumentSnapshot } from 'firebase-admin/firestore'

export interface ReportOptions {
  /** Restrict scans to document ids starting with this prefix. */
  docIdPrefix?: string
  /** Documents per page (default 200, max 500). */
  pageSize?: number
  /** Stop after this many scanned documents per scan (default 20,000). */
  maxDocs?: number
  /** Report "now" (ms) — tests pin it. */
  nowMs?: number
}

export interface ReportResult<Row> {
  report:      string
  generatedAt: string
  scope:       { docIdPrefix: string | null }
  scanned:     number
  truncated:   boolean
  totals:      Record<string, number>
  rows:        Row[]
  /** What this report could NOT determine, stated rather than guessed. */
  limitations: string[]
}

const DEFAULT_PAGE = 200
const DEFAULT_MAX = 20_000
const PREFIX_END = ''

function opts(o: ReportOptions) {
  return {
    prefix:   o.docIdPrefix && o.docIdPrefix.length > 0 ? o.docIdPrefix : null,
    pageSize: Math.max(1, Math.min(o.pageSize ?? DEFAULT_PAGE, 500)),
    maxDocs:  Math.max(1, o.maxDocs ?? DEFAULT_MAX),
    nowMs:    o.nowMs ?? Date.now(),
  }
}

/** Milliseconds from a Firestore Timestamp, Date, number or ISO string; null otherwise. */
export function toMs(v: unknown): number | null {
  if (v == null) return null
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (v instanceof Date) return v.getTime()
  if (typeof v === 'string') { const t = Date.parse(v); return Number.isFinite(t) ? t : null }
  const t = v as { toMillis?: () => number }
  return typeof t.toMillis === 'function' ? t.toMillis() : null
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null)
const int = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : null)

/**
 * Pages a query in document-id order, optionally bounded to an id prefix, until exhausted or
 * `maxDocs` documents were visited. Read-only.
 */
async function scan(
  base: Query,
  o: ReturnType<typeof opts>,
  visit: (doc: QueryDocumentSnapshot) => Promise<void> | void,
): Promise<{ scanned: number; truncated: boolean }> {
  let q = base.orderBy(FieldPath.documentId())
  if (o.prefix) q = q.startAt(o.prefix).endAt(o.prefix + PREFIX_END)
  let last: QueryDocumentSnapshot | null = null
  let scanned = 0
  for (;;) {
    const page = await (last ? q.startAfter(last) : q).limit(o.pageSize).get()
    for (const doc of page.docs) {
      if (scanned >= o.maxDocs) return { scanned, truncated: true }
      scanned++
      await visit(doc)
    }
    if (page.size < o.pageSize) return { scanned, truncated: false }
    last = page.docs[page.docs.length - 1]
  }
}

// ─── a · capacity / add-on orders still `created` ─────────────────────────────

export type OrderEvidence =
  /** A Razorpay payment id was recorded on the order, yet it is not applied. */
  | 'payment_recorded_not_applied'
  /** A Razorpay order exists; whether it was paid is unknown without a gateway lookup. */
  | 'gateway_status_unknown'
  /** No Razorpay order was ever attached — nothing could have been paid. */
  | 'no_razorpay_order'

export interface CreatedOrderRow {
  orderId: string; purpose: string; eventId: string | null; organizerUid: string | null
  razorpayOrderId: string | null; razorpayAmountPaise: number | null; createdAt: string | null
  ageHours: number | null; evidence: OrderEvidence; manualRefundHoldId: string | null; holdRecordExists: boolean
}

export const SERVICE_ORDER_PURPOSES = ['capacity_increase', 'capacity_decrease', 'addon'] as const

export async function reportCapacityAddonOrders(db: Firestore, options: ReportOptions & { olderThanHours?: number } = {}): Promise<ReportResult<CreatedOrderRow>> {
  return reportCreatedOrders(db.collection('licenseOrders').where('purpose', 'in', [...SERVICE_ORDER_PURPOSES]).where('status', '==', 'created'),
    'capacityAddonOrders', db, options)
}

/** e · F-05 — activation orders still `created` after the window (same rows, totals and hold lookup as report a). */
export async function reportActivationOrders(db: Firestore, options: ReportOptions & { olderThanHours?: number } = {}): Promise<ReportResult<CreatedOrderRow>> {
  return reportCreatedOrders(db.collection('licenseOrders').where('purpose', '==', 'purchase').where('status', '==', 'created'),
    'activationOrders', db, options)
}

async function reportCreatedOrders(base: Query, report: string, db: Firestore, options: ReportOptions & { olderThanHours?: number }): Promise<ReportResult<CreatedOrderRow>> {
  const o = opts(options)
  const olderThanMs = Math.max(0, options.olderThanHours ?? 24) * 3_600_000
  const rows: CreatedOrderRow[] = []
  const candidates: CreatedOrderRow[] = []
  const res = await scan(
    base,
    o,
    doc => {
      const d = doc.data() as Record<string, unknown>
      const created = toMs(d.createdAt)
      const age = created === null ? null : o.nowMs - created
      if (age !== null && age < olderThanMs) return                 // still inside its normal checkout window
      const razorpayOrderId = str(d.razorpayOrderId)
      candidates.push({
        orderId: doc.id, purpose: String(d.purpose), eventId: str(d.eventId), organizerUid: str(d.organizerUid),
        razorpayOrderId, razorpayAmountPaise: int(d.razorpayAmountPaise), createdAt: created === null ? null : new Date(created).toISOString(),
        ageHours: age === null ? null : Math.floor(age / 3_600_000),
        evidence: str(d.razorpayPaymentId) ? 'payment_recorded_not_applied' : razorpayOrderId ? 'gateway_status_unknown' : 'no_razorpay_order',
        manualRefundHoldId: str(d.manualRefundHoldId), holdRecordExists: false,
      })
    },
  )
  // The deterministic hold record (lib/licensing/manualRefundHold.ts: failedRefunds/license_hold_{orderId}).
  for (let i = 0; i < candidates.length; i += 300) {
    const chunk = candidates.slice(i, i + 300)
    const holds = await db.getAll(...chunk.map(r => db.doc(`failedRefunds/license_hold_${r.orderId}`)))
    chunk.forEach((r, j) => { r.holdRecordExists = holds[j].exists; rows.push(r) })
  }
  const count = (e: OrderEvidence) => rows.filter(r => r.evidence === e).length
  return {
    report, generatedAt: new Date(o.nowMs).toISOString(), scope: { docIdPrefix: o.prefix },
    scanned: res.scanned, truncated: res.truncated,
    totals: {
      ordersOlderThanWindow: rows.length,
      paymentRecordedNotApplied: count('payment_recorded_not_applied'),
      gatewayStatusUnknown: count('gateway_status_unknown'),
      noRazorpayOrder: count('no_razorpay_order'),
      withHoldRecord: rows.filter(r => r.holdRecordExists).length,
      amountPaiseAtStake: rows.filter(r => r.evidence !== 'no_razorpay_order').reduce((n, r) => n + (r.razorpayAmountPaise ?? 0), 0),
    },
    rows,
    limitations: [
      'Whether a `created` order was paid is NOT checked against Razorpay (Phase 0 makes no gateway calls). "gateway_status_unknown" orders need a gateway lookup before any conclusion.',
      'Orders without a readable createdAt are included (age unknown).',
    ],
  }
}

// ─── f · events sold beyond their configured capacity (F-06) ─────────────────────

export interface OversoldPassRow { passId: string; quantity: number; confirmed: number; reserved: number; excess: number }
export interface OversoldEventRow {
  eventSlug: string; configuredCapacity: number | null; confirmed: number; reserved: number; seatsTaken: number; excess: number
  passes: OversoldPassRow[]
}

/**
 * Seats taken = confirmed registrations + PENDING ones holding a reserved seat (`capacityReserved`), counted from the
 * registrations themselves (never the counter, which is what may have drifted). Compared with `events/{slug}.totalCapacity`
 * when it is a number, and with each capped pass's `quantity`. Count aggregates only; nothing is changed.
 */
export async function reportOversoldEvents(db: Firestore, options: ReportOptions = {}): Promise<ReportResult<OversoldEventRow>> {
  const o = opts(options)
  const rows: OversoldEventRow[] = []
  let uncapped = 0, unstamped = 0, checked = 0
  const count = async (q: Query) => (await q.count().get()).data().count
  const res = await scan(db.collection('events'), o, async doc => {
    const d = doc.data() as Record<string, unknown>
    const cap = d.totalCapacity
    const pricing = (d.pricing ?? null) as { passes?: Array<Record<string, unknown>> } | null
    const cappedPasses = (Array.isArray(pricing?.passes) ? pricing.passes : [])
      .filter(p => p && p.unlimited !== true && typeof p.quantity === 'number' && typeof p.id === 'string' && p.id)
    if (typeof cap !== 'number' && cappedPasses.length === 0) { if (cap === null) uncapped++; else unstamped++; return }
    checked++
    const regs = db.collection('registrations').where('eventSlug', '==', doc.id)
    const [confirmed, reserved] = await Promise.all([
      count(regs.where('status', '==', 'confirmed')),
      count(regs.where('status', '==', 'pending').where('capacityReserved', '==', true)),
    ])
    const passes: OversoldPassRow[] = []
    for (const p of cappedPasses) {
      const pid = String(p.id), quantity = Number(p.quantity)
      const [pc, pr] = await Promise.all([
        count(regs.where('status', '==', 'confirmed').where('passId', '==', pid)),
        count(regs.where('status', '==', 'pending').where('capacityReserved', '==', true).where('passId', '==', pid)),
      ])
      if (pc + pr > quantity) passes.push({ passId: pid, quantity, confirmed: pc, reserved: pr, excess: pc + pr - quantity })
    }
    const seatsTaken = confirmed + reserved
    const excess = typeof cap === 'number' ? Math.max(0, seatsTaken - cap) : 0
    if (excess > 0 || passes.length > 0) {
      rows.push({ eventSlug: doc.id, configuredCapacity: typeof cap === 'number' ? cap : null, confirmed, reserved, seatsTaken, excess, passes })
    }
  })
  return {
    report: 'oversoldEvents', generatedAt: new Date(o.nowMs).toISOString(), scope: { docIdPrefix: o.prefix },
    scanned: res.scanned, truncated: res.truncated,
    totals: {
      eventsChecked: checked, oversoldEvents: rows.filter(r => r.excess > 0).length,
      eventsWithOversoldPasses: rows.filter(r => r.passes.length > 0).length,
      excessSeats: rows.reduce((n, r) => n + r.excess, 0), uncappedEvents: uncapped, capacityNotStamped: unstamped,
    },
    rows,
    limitations: [
      'Capacity is `events/{slug}.totalCapacity` when it is a number; an event without one (a legacy unstamped document) is counted as capacityNotStamped and not checked event-wide (its capped passes still are).',
      'Seats are counted from the registrations (confirmed + pending with a reserved seat), not from registrationCounters.',
      'An excess is reported, never corrected: no registration, capacity, refund or counter is changed.',
    ],
  }
}

// ─── b · orphaned certificate allowance units ─────────────────────────────────

export interface OrphanCertificateUnitRow {
  draftId: string; unitKey: string; certificateId: string; quantity: number | null
  createdAt: string | null; state: 'no_certificate_no_claim' | 'no_certificate_claim_exists'
}

export async function reportOrphanedCertificateUnits(db: Firestore, options: ReportOptions = {}): Promise<ReportResult<OrphanCertificateUnitRow>> {
  const o = opts(options)
  const rows: OrphanCertificateUnitRow[] = []
  let unitsScanned = 0
  const res = await scan(db.collection('eventServiceAllowances'), o, async ledger => {
    // Unit keys `cert_{certificateId}` (lib/certificates/generate.ts), paged within the ledger.
    const usage = ledger.ref.collection('usage')
    let last: QueryDocumentSnapshot | null = null
    for (;;) {
      let q = usage.where(FieldPath.documentId(), '>=', 'cert_').where(FieldPath.documentId(), '<', 'cert`').orderBy(FieldPath.documentId()).limit(o.pageSize)
      if (last) q = q.startAfter(last)
      const page = await q.get()
      if (page.empty) break
      unitsScanned += page.size
      const certIds = page.docs.map(u => u.id.slice('cert_'.length))
      const certs = await db.getAll(...certIds.map(id => db.collection('certificates').doc(id)))
      for (let i = 0; i < page.docs.length; i++) {
        if (certs[i].exists) continue
        const u = page.docs[i].data() as Record<string, unknown>
        const claim = await db.collection('certificateClaims').where('certificateId', '==', certIds[i]).limit(1).get()
        const created = toMs(u.createdAt)
        rows.push({
          draftId: ledger.id, unitKey: page.docs[i].id, certificateId: certIds[i], quantity: int(u.quantity),
          createdAt: created === null ? null : new Date(created).toISOString(),
          state: claim.empty ? 'no_certificate_no_claim' : 'no_certificate_claim_exists',
        })
      }
      if (page.size < o.pageSize) break
      last = page.docs[page.docs.length - 1]
    }
  })
  return {
    report: 'orphanedCertificateUnits', generatedAt: new Date(o.nowMs).toISOString(), scope: { docIdPrefix: o.prefix },
    scanned: res.scanned, truncated: res.truncated,
    totals: {
      ledgersScanned: res.scanned,
      certificateUnitsScanned: unitsScanned,
      orphanedNoClaim: rows.filter(r => r.state === 'no_certificate_no_claim').length,
      noCertificateClaimExists: rows.filter(r => r.state === 'no_certificate_claim_exists').length,
      unitsAtStake: rows.filter(r => r.state === 'no_certificate_no_claim').reduce((n, r) => n + (r.quantity ?? 1), 0),
    },
    rows,
    limitations: [
      '"no_certificate_claim_exists" may be an issuance still in progress (claims expire after 15 minutes); only "no_certificate_no_claim" is a probable leak.',
      'A certificate deleted on purpose after issuance would also appear as "no_certificate" — review before any repair.',
    ],
  }
}

// ─── c · legacy communication-wallet balances ─────────────────────────────────

export interface LegacyWalletRow {
  organizerUid: string; balancePaise: number | null; balanceValid: boolean; updatedAt: string | null
}

export async function reportLegacyWalletBalances(db: Firestore, options: ReportOptions = {}): Promise<ReportResult<LegacyWalletRow>> {
  const o = opts(options)
  const rows: LegacyWalletRow[] = []
  let zero = 0
  const res = await scan(db.collection('organizerWallets'), o, doc => {
    const d = doc.data() as Record<string, unknown>
    const b = d.balancePaise
    const valid = typeof b === 'number' && Number.isInteger(b) && b >= 0
    if (valid && b === 0) { zero++; return }
    const updated = toMs(d.updatedAt)
    rows.push({ organizerUid: doc.id, balancePaise: typeof b === 'number' ? b : null, balanceValid: valid, updatedAt: updated === null ? null : new Date(updated).toISOString() })
  })
  const positive = rows.filter(r => r.balanceValid)
  return {
    report: 'legacyWalletBalances', generatedAt: new Date(o.nowMs).toISOString(), scope: { docIdPrefix: o.prefix },
    scanned: res.scanned, truncated: res.truncated,
    totals: {
      walletsScanned: res.scanned,
      walletsAtZero: zero,
      walletsWithBalance: positive.length,
      totalBalancePaise: positive.reduce((n, r) => n + (r.balancePaise ?? 0), 0),
      walletsWithInvalidBalance: rows.length - positive.length,
    },
    rows,
    limitations: [
      'The balance field is reported as stored; it is not re-derived from walletTransactions (the ledger-chain check is a later phase).',
      'How these balances should be treated is owner decision D-2 — this report changes nothing.',
    ],
  }
}

// ─── d · retired Media Credits ────────────────────────────────────────────────

export interface MediaCreditRow {
  collection: 'mediaCreditPurchases' | 'mediaCreditRefunds'; id: string; organizerUid: string | null
  status: string; credits: number | null; amountPaise: number | null; createdAt: string | null
  finding: 'purchase_paid_not_granted' | 'purchase_pending_with_payment' | 'refund_approved_not_settled'
}

export async function reportRetiredMediaCredits(db: Firestore, options: ReportOptions = {}): Promise<ReportResult<MediaCreditRow>> {
  const o = opts(options)
  const rows: MediaCreditRow[] = []
  let scanned = 0, truncated = false
  const row = (collection: MediaCreditRow['collection'], doc: QueryDocumentSnapshot, finding: MediaCreditRow['finding'], amountField: string): MediaCreditRow => {
    const d = doc.data() as Record<string, unknown>
    const created = toMs(d.createdAt)
    return {
      collection, id: doc.id, organizerUid: str(d.organizerUid), status: String(d.status ?? ''), credits: int(d.credits),
      amountPaise: int(d[amountField]), createdAt: created === null ? null : new Date(created).toISOString(), finding,
    }
  }
  // `paid` is not a stage of a healthy purchase (features/media-credits/types: pending → granted).
  for (const status of ['paid', 'pending'] as const) {
    const r = await scan(db.collection('mediaCreditPurchases').where('status', '==', status), o, doc => {
      const d = doc.data() as Record<string, unknown>
      if (status === 'paid') rows.push(row('mediaCreditPurchases', doc, 'purchase_paid_not_granted', 'amountPaise'))
      else if (str(d.gatewayPaymentId)) rows.push(row('mediaCreditPurchases', doc, 'purchase_pending_with_payment', 'amountPaise'))
    })
    scanned += r.scanned; truncated ||= r.truncated
  }
  for (const status of ['approved', 'settling'] as const) {
    const r = await scan(db.collection('mediaCreditRefunds').where('status', '==', status), o, doc => {
      rows.push(row('mediaCreditRefunds', doc, 'refund_approved_not_settled', 'refundAmountPaise'))
    })
    scanned += r.scanned; truncated ||= r.truncated
  }
  const of = (f: MediaCreditRow['finding']) => rows.filter(r => r.finding === f)
  return {
    report: 'retiredMediaCredits', generatedAt: new Date(o.nowMs).toISOString(), scope: { docIdPrefix: o.prefix },
    scanned, truncated,
    totals: {
      purchasesPaidNotGranted: of('purchase_paid_not_granted').length,
      purchasesPendingWithPayment: of('purchase_pending_with_payment').length,
      refundsApprovedNotSettled: of('refund_approved_not_settled').length,
      purchaseAmountPaise: [...of('purchase_paid_not_granted'), ...of('purchase_pending_with_payment')].reduce((n, r) => n + (r.amountPaise ?? 0), 0),
      refundAmountPaise: of('refund_approved_not_settled').reduce((n, r) => n + (r.amountPaise ?? 0), 0),
    },
    rows,
    limitations: [
      'A pending purchase WITH a payment id may still be settling; whether it was captured is not checked against the gateway.',
      'Media Credits are retired (purchases, grants and new refunds return 410); any item here needs a manual decision.',
    ],
  }
}

export const PHASE0_REPORTS = {
  'capacity-addon-orders':      reportCapacityAddonOrders,
  'orphaned-certificate-units': reportOrphanedCertificateUnits,
  'legacy-wallet-balances':     reportLegacyWalletBalances,
  'retired-media-credits':      reportRetiredMediaCredits,
  'activation-orders':          reportActivationOrders,
  'oversold-events':            reportOversoldEvents,
} as const
export type Phase0ReportName = keyof typeof PHASE0_REPORTS

/**
 * Phase 0 target guard (pure). The reports may run ONLY against the Firebase emulator: an emulator
 * host must be set and the project must be a `demo-` project (Firebase tooling never lets a demo
 * project reach a real backend). Running against production is a separate, approved change (D-20).
 */
export function phase0TargetProblem(env: Record<string, string | undefined>): string | null {
  if (!env.FIRESTORE_EMULATOR_HOST) return 'FIRESTORE_EMULATOR_HOST is not set — Phase 0 reports run only against the Firebase emulator.'
  const project = env.GCLOUD_PROJECT ?? env.GOOGLE_CLOUD_PROJECT ?? ''
  if (!project.startsWith('demo-')) return `Project "${project || '(unset)'}" is not a demo- project — Phase 0 reports never target a real project.`
  return null
}
