// Admin License Coupon management (EA-4 S2). Server-only (Admin SDK).
//
// The single place admin coupon reads + mutations live. Every mutation validates
// server-side, requires a reason, and records an adminAuditLogs entry. Coupons are
// NEVER deleted — they are archived. This extends the existing admin/license
// surface; it does not touch registration/ticket/donation coupons.

import { FieldValue, AggregateField } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { stageAdminAudit } from '@/lib/admin/audit'
import type { AdminAuditAction } from '@/lib/admin/auditConstants'
import {
  LICENSE_COUPONS_COLLECTION, LICENSE_COUPON_SCOPES, normalizeCouponCode, deriveCouponLifecycle, couponScopeOf,
  type LicenseCouponDoc, type LicenseCouponType, type LicenseCouponLifecycle, type LicenseCouponScope,
} from '@/lib/licensing/coupons'
import { LICENSE_COUPON_REDEMPTIONS_COLLECTION } from '@/lib/licensing/coupons/redemption'
import { LICENSE_ORDERS_COLLECTION } from '@/lib/licensing/schema'
import { isEventLicenseTier, isEventLicenseTierV2, type AnyEventLicenseTier } from '@/lib/licensing/eventLicense'
// RD-PRINT-BILL-P3 — licence and ID-badge coupons share ONE code namespace (read-only here).
import { BADGE_COUPONS_COLLECTION } from '@/lib/licensing/badgeCoupons/types'

/** The badge-coupon document holding a code, read inside a create/clone transaction (never written here). */
const badgeNamespaceRef = (code: string) => adminDb.collection(BADGE_COUPONS_COLLECTION).doc(code)
const CODE_TAKEN_BY_BADGE = 'This code is already used by an ID badge coupon. Coupon codes are unique across licence and badge coupons.'

export class CouponAdminError extends Error {
  constructor(message: string, public readonly status = 400) { super(message); this.name = 'CouponAdminError' }
}

// RD-LICENSE-GA-03: a coupon may restrict to V1 OR V2 tiers (both vocabularies), so tier
// restrictions are no longer V1-only. A V2 purchase matches a V2 restriction; historical
// V1 coupons keep working.
const isAnyLicenseTier = (t: unknown): t is AnyEventLicenseTier => isEventLicenseTier(t) || isEventLicenseTierV2(t)

const col = () => adminDb.collection(LICENSE_COUPONS_COLLECTION)

export interface CouponInput {
  code?: string; description?: string; type?: LicenseCouponType; value?: number
  /**
   * RD-COUPON-COMBINED — 'activation' (version-1: the activation fee of a new event, GST-inclusive) or 'combined'
   * (version-2: capacity + every prepaid service, before GST; a fixed value is a PRE-GST amount — D1). Set at
   * creation and IMMUTABLE afterwards; an existing coupon is converted only by cloning it (D2). Absent ⇒ activation.
   */
  scope?: LicenseCouponScope
  maxDiscountPaise?: number | null; minPurchasePaise?: number | null; maxPurchasePaise?: number | null
  activatesAt?: string | null; expiresAt?: string | null
  usageLimit?: number | null; perOrganizerLimit?: number | null
  tiers?: string[]; eventTypes?: string[]
  enabled?: boolean; priority?: number; stackable?: boolean
  visibility?: 'public' | 'private'; campaign?: string; internalNotes?: string
}

export interface CouponRow extends LicenseCouponDoc { lifecycle: LicenseCouponLifecycle }
export interface CouponUsage {
  currentUses: number; paidRedemptions: number; discountGivenPaise: number
  /**
   * RD-COUPON-COMBINED — from the immutable redemption records (one per settled checkout, written only by the shared
   * redemption module). Bounded read; `truncated` when more records exist than were read.
   */
  redemptions?: {
    total: number; truncated: boolean
    byOrderType: { lic: number; add: number; cap: number }
    discountTaxablePaise: number; payableReductionPaise: number; freeOrders: number
    recent: Array<{ redemptionId: string; orderId: string; orderType: string; eventId: string; organizerUid: string; pricingVersion: number; payablePaise: number; payableReductionPaise: number; settlementMode: string; createdAtMs: number | null }>
  }
}

const isIntOrNull = (v: unknown): v is number | null => v === null || (typeof v === 'number' && Number.isInteger(v) && v >= 0)
const isIso       = (v: unknown): v is string | null => v === null || (typeof v === 'string' && !Number.isNaN(Date.parse(v)))

function validateNew(input: CouponInput): void {
  if (!input.type || !['percentage', 'fixed', 'free'].includes(input.type)) throw new CouponAdminError('A valid coupon type is required')
  const v = input.value ?? 0
  if (input.type === 'percentage' && (typeof v !== 'number' || v <= 0 || v > 100)) throw new CouponAdminError('percentage value must be 1..100')
  if (input.type === 'fixed' && (typeof v !== 'number' || !Number.isInteger(v) || v <= 0)) throw new CouponAdminError('fixed value must be a positive integer (paise)')
  for (const [k, val] of Object.entries({ maxDiscountPaise: input.maxDiscountPaise, minPurchasePaise: input.minPurchasePaise, maxPurchasePaise: input.maxPurchasePaise, usageLimit: input.usageLimit, perOrganizerLimit: input.perOrganizerLimit })) {
    if (val !== undefined && !isIntOrNull(val)) throw new CouponAdminError(`${k} must be a non-negative integer or null`)
  }
  if (input.activatesAt !== undefined && !isIso(input.activatesAt)) throw new CouponAdminError('activatesAt must be an ISO date or null')
  if (input.expiresAt !== undefined && !isIso(input.expiresAt)) throw new CouponAdminError('expiresAt must be an ISO date or null')
  if (input.tiers && input.tiers.some(t => !isAnyLicenseTier(t))) throw new CouponAdminError('tiers contains an invalid license tier')
  // RD-LEGACY-01 — licence tiers are retired, so no NEW tier restriction may be set (clearing one with
  // `tiers: []` is still allowed). Coupons restricted to a tier before retirement keep their stored
  // restriction, read as history by the validator.
  if (input.tiers && input.tiers.length > 0) throw new CouponAdminError('Tier restrictions are retired — RegisterDesk has no licence tiers.')
  if (input.scope !== undefined && !LICENSE_COUPON_SCOPES.includes(input.scope)) throw new CouponAdminError(`scope must be one of: ${LICENSE_COUPON_SCOPES.join(', ')}`)
  // RD-COUPON-COMBINED — ranges that could never match are refused (checked when both ends are in this input).
  const min = input.minPurchasePaise, max = input.maxPurchasePaise
  if (typeof min === 'number' && typeof max === 'number' && min > max) throw new CouponAdminError('minPurchasePaise cannot exceed maxPurchasePaise')
  if (typeof input.activatesAt === 'string' && typeof input.expiresAt === 'string' && Date.parse(input.activatesAt) >= Date.parse(input.expiresAt)) {
    throw new CouponAdminError('activatesAt must be before expiresAt')
  }
}

function docFromInput(code: string, input: CouponInput, createdBy: string): LicenseCouponDoc {
  return {
    code,
    description:       input.description ?? '',
    type:             input.type as LicenseCouponType,
    value:            input.value ?? 0,
    // RD-COUPON-COMBINED — stored explicitly on every new coupon (a missing field still reads as 'activation').
    scope:            input.scope ?? 'activation',
    maxDiscountPaise:  input.maxDiscountPaise ?? null,
    minPurchasePaise:  input.minPurchasePaise ?? null,
    maxPurchasePaise:  input.maxPurchasePaise ?? null,
    activatesAt:      input.activatesAt ?? null,
    expiresAt:        input.expiresAt ?? null,
    usageLimit:        input.usageLimit ?? null,
    perOrganizerLimit: input.perOrganizerLimit ?? null,
    currentUses:      0,
    restrictions:     { tiers: (input.tiers ?? []).filter(isAnyLicenseTier), eventTypes: input.eventTypes ?? [] },
    enabled:          input.enabled ?? false,
    paused:           false,
    archived:         false,
    priority:         typeof input.priority === 'number' ? input.priority : 0,
    stackable:        input.stackable ?? false,
    visibility:       input.visibility === 'public' ? 'public' : 'private',
    campaign:         input.campaign ?? '',
    internalNotes:    input.internalNotes ?? '',
    version:          1,
    createdBy,
    createdAt:        FieldValue.serverTimestamp(),
    updatedAt:        FieldValue.serverTimestamp(),
  }
}

/**
 * RD-PHASE4-S4 — the audit row is STAGED on the mutation's own transaction (it used to be a
 * detached, swallowed write): the coupon change and its audit commit together or not at all.
 */
function stageAudit(
  tx: FirebaseFirestore.Transaction, adminUid: string, action: AdminAuditAction, code: string, reason: string,
  extra: { metadata?: Record<string, unknown>; before?: unknown; after?: unknown; changedFields?: string[] } = {},
): void {
  stageAdminAudit(tx, {
    adminUid, actorRole: 'super_admin', action, entityType: 'license_coupon', entityId: code,
    reason,
    changedFields: extra.changedFields,
    before: extra.before,
    after:  extra.after,
    metadata: { ...(extra.metadata ?? {}), reason },
    correlation: { couponCode: code },
  })
}

/** Firestore-safe comparable form of a coupon value (sentinels / timestamps → strings). */
const plain = (v: unknown): unknown => {
  if (v === undefined) return null
  if (v && typeof (v as { toMillis?: () => number }).toMillis === 'function') return (v as { toMillis: () => number }).toMillis()
  return v
}

// ─── Reads ──────────────────────────────────────────────────────────────────────

export async function listCoupons(opts: { includeArchived?: boolean } = {}): Promise<CouponRow[]> {
  const snap = await col().limit(500).get()
  const nowMs = Date.now()
  return snap.docs
    .map(d => d.data() as LicenseCouponDoc)
    .filter(c => opts.includeArchived || !c.archived)
    .map(c => ({ ...c, lifecycle: deriveCouponLifecycle(c, nowMs) }))
    .sort((a, b) => b.priority - a.priority || a.code.localeCompare(b.code))
}

export async function getCouponUsage(code: string): Promise<CouponUsage> {
  const ref = col().doc(normalizeCouponCode(code))
  const snap = await ref.get()
  const currentUses = snap.exists ? ((snap.data() as LicenseCouponDoc).currentUses ?? 0) : 0
  const paidQ = adminDb.collection(LICENSE_ORDERS_COLLECTION).where('couponCode', '==', normalizeCouponCode(code)).where('status', '==', 'paid')
  let paidRedemptions = 0, discountGivenPaise = 0
  try { paidRedemptions = (await paidQ.count().get()).data().count } catch { /* index */ }
  try { discountGivenPaise = (await paidQ.aggregate({ s: AggregateField.sum('discountPaise') }).get()).data().s ?? 0 } catch { /* index */ }
  return { currentUses, paidRedemptions, discountGivenPaise, redemptions: await readRedemptionSummary(normalizeCouponCode(code)) }
}

const REDEMPTION_READ_LIMIT = 1000
/** RD-COUPON-COMBINED — a bounded summary of a code's redemption records (single-field query; no extra index). */
async function readRedemptionSummary(code: string): Promise<CouponUsage['redemptions']> {
  try {
    const snap = await adminDb.collection(LICENSE_COUPON_REDEMPTIONS_COLLECTION).where('code', '==', code).limit(REDEMPTION_READ_LIMIT + 1).get()
    const docs = snap.docs.slice(0, REDEMPTION_READ_LIMIT)
    const int = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : 0)
    const byOrderType = { lic: 0, add: 0, cap: 0 }
    let discountTaxablePaise = 0, payableReductionPaise = 0, freeOrders = 0
    const rows = docs.map(d => {
      const r = d.data()
      const t = r.orderType === 'add' || r.orderType === 'cap' ? r.orderType : 'lic'
      byOrderType[t as 'lic' | 'add' | 'cap'] += 1
      discountTaxablePaise += int(r.discountTaxablePaise)
      payableReductionPaise += int(r.payableReductionPaise)
      if (r.settlementMode === 'free_coupon') freeOrders += 1
      const at = r.createdAt && typeof r.createdAt.toMillis === 'function' ? r.createdAt.toMillis() as number : null
      return {
        redemptionId: d.id, orderId: String(r.orderId ?? ''), orderType: t, eventId: String(r.eventId ?? ''), organizerUid: String(r.organizerUid ?? ''),
        pricingVersion: int(r.pricingVersion), payablePaise: int(r.payablePaise), payableReductionPaise: int(r.payableReductionPaise),
        settlementMode: String(r.settlementMode ?? ''), createdAtMs: at,
      }
    })
    rows.sort((a, b) => (b.createdAtMs ?? 0) - (a.createdAtMs ?? 0))
    return { total: docs.length, truncated: snap.docs.length > REDEMPTION_READ_LIMIT, byOrderType, discountTaxablePaise, payableReductionPaise, freeOrders, recent: rows.slice(0, 25) }
  } catch (e) {
    console.error('[admin/license-coupons] redemption summary failed', e)
    return undefined
  }
}

// ─── Mutations ──────────────────────────────────────────────────────────────────

export async function createCoupon(input: CouponInput, adminUid: string, reason: string): Promise<CouponRow> {
  const code = normalizeCouponCode(input.code ?? '')
  if (!/^[A-Z0-9_-]{3,40}$/.test(code)) throw new CouponAdminError('code must be 3–40 chars: A–Z, 0–9, _ or -')
  validateNew(input)
  const ref = col().doc(code)
  const doc = docFromInput(code, input, adminUid)
  // RD-PHASE4-S4 · F11 — APPEND-ONLY create, in a transaction with its audit row: two concurrent
  // creates of one code can no longer both "succeed" (the old get-then-set let the second
  // silently overwrite the first, currentUses included).
  await adminDb.runTransaction(async tx => {
    const [mine, badge] = await Promise.all([tx.get(ref), tx.get(badgeNamespaceRef(code))])
    if (mine.exists) throw new CouponAdminError('A coupon with this code already exists', 409)
    if (badge.exists) throw new CouponAdminError(CODE_TAKEN_BY_BADGE, 409)
    tx.create(ref, doc)
    stageAudit(tx, adminUid, 'license_coupon.created', code, reason, {
      metadata: { type: doc.type, value: doc.value, scope: doc.scope },
      after: { type: doc.type, value: doc.value, scope: doc.scope, usageLimit: doc.usageLimit, perOrganizerLimit: doc.perOrganizerLimit, enabled: doc.enabled },
    })
  })
  return { ...doc, lifecycle: deriveCouponLifecycle(doc, Date.now()) }
}

export async function updateCoupon(code: string, input: CouponInput, adminUid: string, reason: string): Promise<void> {
  const ref = col().doc(normalizeCouponCode(code))
  await adminDb.runTransaction(async tx => {
    const snap = await tx.get(ref)
    if (!snap.exists) throw new CouponAdminError('Coupon not found', 404)
    const cur = snap.data() as LicenseCouponDoc
    // RD-COUPON-COMBINED · D2 — the scope is fixed at creation. Converting a coupon means CLONING it to a new code
    // with the new scope; existing orders keep the terms they were priced on (D13 — frozen on each v2 order).
    if (input.scope !== undefined && input.scope !== couponScopeOf(cur)) {
      throw new CouponAdminError('A coupon’s scope cannot be changed. Clone it to a new code with the new scope instead.')
    }
    // Only editable fields (never code/scope/currentUses/createdAt). Re-validate type/value if present.
    validateNew({
      type: input.type ?? cur.type, value: input.value ?? cur.value, ...input,
      minPurchasePaise: input.minPurchasePaise !== undefined ? input.minPurchasePaise : cur.minPurchasePaise,
      maxPurchasePaise: input.maxPurchasePaise !== undefined ? input.maxPurchasePaise : cur.maxPurchasePaise,
      activatesAt: input.activatesAt !== undefined ? input.activatesAt : cur.activatesAt,
      expiresAt: input.expiresAt !== undefined ? input.expiresAt : cur.expiresAt,
    })
    const patch: Record<string, unknown> = { updatedAt: FieldValue.serverTimestamp(), version: (cur.version ?? 1) + 1 }
    const editable: (keyof CouponInput)[] = ['description', 'type', 'value', 'maxDiscountPaise', 'minPurchasePaise', 'maxPurchasePaise', 'activatesAt', 'expiresAt', 'usageLimit', 'perOrganizerLimit', 'enabled', 'priority', 'stackable', 'visibility', 'campaign', 'internalNotes']
    for (const k of editable) if (input[k] !== undefined) patch[k] = input[k]
    if (input.tiers !== undefined || input.eventTypes !== undefined) {
      patch.restrictions = { tiers: (input.tiers ?? cur.restrictions.tiers).filter(isAnyLicenseTier), eventTypes: input.eventTypes ?? cur.restrictions.eventTypes }
    }
    tx.set(ref, patch, { merge: true })
    // RD-PHASE4-S4 — before/after of exactly the fields this edit wrote.
    const fields = Object.keys(patch).filter(k => k !== 'updatedAt' && k !== 'version')
    const curRec = cur as unknown as Record<string, unknown>
    stageAudit(tx, adminUid, 'license_coupon.updated', cur.code, reason, {
      metadata: { fields: Object.keys(patch) },
      changedFields: fields,
      before: Object.fromEntries(fields.map(k => [k, plain(curRec[k])])),
      after:  Object.fromEntries(fields.map(k => [k, plain(patch[k])])),
    })
  })
}

/**
 * Clone a coupon to a new code (disabled, unused, version 1). RD-COUPON-COMBINED · D2 — `scope` converts it: an
 * activation coupon becomes a combined one by cloning (the source is untouched; its orders keep their terms).
 */
export async function cloneCoupon(code: string, newCode: string, adminUid: string, reason: string, scope?: LicenseCouponScope): Promise<CouponRow> {
  const nc = normalizeCouponCode(newCode)
  if (!/^[A-Z0-9_-]{3,40}$/.test(nc)) throw new CouponAdminError('New code must be 3–40 chars: A–Z, 0–9, _ or -')
  if (scope !== undefined && !LICENSE_COUPON_SCOPES.includes(scope)) throw new CouponAdminError(`scope must be one of: ${LICENSE_COUPON_SCOPES.join(', ')}`)
  // RD-PHASE4-S4 — append-only create of the clone, with its audit row, in one transaction.
  const clone = await adminDb.runTransaction(async tx => {
    const [src, dst, badge] = await Promise.all([tx.get(col().doc(normalizeCouponCode(code))), tx.get(col().doc(nc)), tx.get(badgeNamespaceRef(nc))])
    if (!src.exists) throw new CouponAdminError('Source coupon not found', 404)
    if (dst.exists) throw new CouponAdminError('A coupon with the new code already exists', 409)
    if (badge.exists) throw new CouponAdminError(CODE_TAKEN_BY_BADGE, 409)
    const c = src.data() as LicenseCouponDoc
    const fromScope = couponScopeOf(c)
    const toScope = scope ?? fromScope
    // A retired tier restriction never carries into a combined coupon (tiers do not exist in version-2 pricing).
    if (toScope === 'combined' && (c.restrictions?.tiers ?? []).length > 0) {
      throw new CouponAdminError('This coupon is restricted to retired licence tiers, so it cannot become a combined coupon.')
    }
    const next: LicenseCouponDoc = {
      ...c, code: nc, scope: toScope, currentUses: 0, enabled: false, paused: false, archived: false, version: 1,
      createdBy: adminUid, createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(),
    }
    tx.create(col().doc(nc), next)
    stageAudit(tx, adminUid, 'license_coupon.cloned', nc, reason, { metadata: { from: c.code, fromScope, toScope }, after: { scope: toScope, type: next.type, value: next.value } })
    return next
  })
  return { ...clone, lifecycle: deriveCouponLifecycle(clone, Date.now()) }
}

export type CouponStateAction = 'pause' | 'resume' | 'archive'

export async function setCouponState(code: string, action: CouponStateAction, adminUid: string, reason: string): Promise<void> {
  const ref = col().doc(normalizeCouponCode(code))
  const patch =
    action === 'pause'   ? { paused: true } :
    action === 'resume'  ? { paused: false } :
                           { archived: true, paused: true }
  const auditAction: AdminAuditAction =
    action === 'pause' ? 'license_coupon.paused' : action === 'resume' ? 'license_coupon.resumed' : 'license_coupon.archived'
  await adminDb.runTransaction(async tx => {
    const snap = await tx.get(ref)
    if (!snap.exists) throw new CouponAdminError('Coupon not found', 404)
    const cur = snap.data() as LicenseCouponDoc
    tx.set(ref, { ...patch, updatedAt: FieldValue.serverTimestamp() }, { merge: true })
    stageAudit(tx, adminUid, auditAction, normalizeCouponCode(code), reason, {
      changedFields: Object.keys(patch),
      before: { paused: cur.paused ?? false, archived: cur.archived ?? false },
      after:  { ...{ paused: cur.paused ?? false, archived: cur.archived ?? false }, ...patch },
    })
  })
}
