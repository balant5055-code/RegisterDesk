// Firestore index gap closure (2026-11-10). A read-only production audit found aggregate and
// filtered queries with NO composite index in firestore.indexes.json (U1–U10), and four
// production-only liveChatConversations indexes that a full index deploy would offer to delete.
//
// The emulator never enforces composite indexes, so these gaps are invisible to every emulator
// suite. In production each query fails with FAILED_PRECONDITION; most callers then show a figure
// as "unavailable", and U6 (coupon discount) silently showed ₹0.
//
// Why sum() needs its own index: a composite index only holds documents that carry EVERY field in
// it, so a sum over equality filters is served by an index of exactly (equality fields…, summed
// field). A wider index with extra fields (e.g. the 5-sum platformTransactions index) holds a
// different document set and cannot serve it. Signatures are compared with field ORDER and
// DIRECTION, never by field name alone (see broadcastUndatedIndexSafety.test.ts for why).

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const read = (p: string) => readFileSync(resolve(process.cwd(), p), 'utf8')

interface IndexField { fieldPath: string; order?: string; arrayConfig?: string; vectorConfig?: unknown }
interface IndexDef { collectionGroup: string; queryScope: string; fields: IndexField[] }

const INDEXES: IndexDef[] = JSON.parse(read('firestore.indexes.json')).indexes

/** Index signature ignoring the implicit __name__ tail. */
const sig = (i: IndexDef) =>
  `${i.collectionGroup}|${i.queryScope}|` +
  i.fields.filter(f => f.fieldPath !== '__name__')
    .map(f => `${f.fieldPath}:${f.order ?? `array:${f.arrayConfig}`}`).join(',')
const SIGS = new Set(INDEXES.map(sig))
const A = 'ASCENDING', D = 'DESCENDING'
const idx = (cg: string, ...fields: [string, string][]) =>
  `${cg}|COLLECTION|` + fields.map(([p, o]) => `${p}:${o}`).join(',')

/** Each required index, with the source file and the query text that needs it. */
const REQUIRED: { id: string; index: string; file: string; query: string[] }[] = [
  { id: 'U1 event wallet · slug charges sum',
    index: idx('walletTransactions', ['organizerUid', A], ['metadata.eventSlug', A], ['amountPaise', A]),
    file: 'lib/wallet/eventWalletService.ts',
    query: [`ledger.where('organizerUid', '==', uid).where('metadata.eventSlug', '==', slug)`, `sumOrNull(bySlug, 'amountPaise')`] },
  { id: 'U2 event wallet · slug refund credits sum',
    index: idx('walletTransactions', ['organizerUid', A], ['metadata.eventSlug', A], ['type', A], ['amountPaise', A]),
    file: 'lib/wallet/eventWalletService.ts',
    query: [`bySlug.where('type', '==', 'refund')`, `sumOrNull(bySlugCredit, 'amountPaise')`] },
  { id: 'U3 event wallet · certificate charges sum',
    index: idx('walletTransactions', ['organizerUid', A], ['type', A], ['metadata.eventId', A], ['amountPaise', A]),
    file: 'lib/wallet/eventWalletService.ts',
    query: [`.where('type', '==', 'certificate_charge').where('metadata.eventId', '==', f.draftId)`, `sumOrNull(byCert, 'amountPaise')`] },
  { id: 'U4a wallet overview · total spend',
    index: idx('communicationUsage', ['organizerUid', A], ['costPaise', A]),
    file: 'app/api/organizer/wallet/overview/route.ts',
    query: [`adminDb.collection('communicationUsage').where('organizerUid', '==', uid)`, `AggregateField.sum('costPaise')`, `sumOf(usage)`] },
  { id: 'U4b wallet overview · spend per channel',
    index: idx('communicationUsage', ['organizerUid', A], ['channel', A], ['costPaise', A]),
    file: 'app/api/organizer/wallet/overview/route.ts',
    query: [`sumOf(usage.where('channel', '==', 'email'))`] },
  { id: 'U5 admin wallet event detail · WhatsApp cost',
    index: idx('communicationUsage', ['organizerUid', A], ['eventSlug', A], ['channel', A], ['costPaise', A]),
    file: 'lib/admin/walletManagementService.ts',
    query: [`adminDb.collection('communicationUsage').where('organizerUid', '==', owner).where('eventSlug', '==', slug)`, `usage.where('channel', '==', 'whatsapp'), 'costPaise')`] },
  { id: 'U6 licence coupon · discount given',
    index: idx('licenseOrders', ['couponCode', A], ['status', A], ['discountPaise', A]),
    file: 'lib/admin/licenseCouponService.ts',
    query: [`.where('couponCode', '==', normalizeCouponCode(code)).where('status', '==', 'paid')`, `AggregateField.sum('discountPaise')`] },
  { id: 'U7 admin media-credit ledger · reason filter',
    index: idx('mediaCreditLedger', ['reason', A], ['createdAt', D]),
    file: 'features/media-credits/repositories/ledgerRepo.ts',
    query: [`q = q.where('reason', '==', input.reason)`, `q.orderBy('createdAt', 'desc')`] },
  { id: 'U8 wallet reconciliation · ledger net total',
    index: idx('platformTransactions', ['organizerUid', A], ['netSettlementPaise', A]),
    file: 'lib/reconciliation/wallets.ts',
    query: [`sumField(adminDb.collection('platformTransactions').where('organizerUid', '==', uid), 'netSettlementPaise')`] },
  { id: 'U9 wallet reconciliation · paid-out total',
    index: idx('settlementRequests', ['organizerUid', A], ['status', A], ['amountPaise', A]),
    file: 'lib/reconciliation/wallets.ts',
    query: [`sumField(adminDb.collection('settlementRequests').where('organizerUid', '==', uid).where('status', '==', 'paid'), 'amountPaise')`] },
  { id: 'U10 event analytics · communication spend',
    index: idx('emailLogs', ['eventId', A], ['costPaise', A]),
    file: 'lib/analytics/communicationsSources.ts',
    query: [`const logs = () => adminDb.collection('emailLogs')`, `.where('eventId', '==', eventId)\n    .aggregate({ c: AggregateField.sum('costPaise') })`] },
  { id: 'RBC-1 usage verification',
    index: idx('usage', ['service', A], ['quantity', A]),
    file: 'lib/wallet/serviceRequests.ts',
    query: [`AggregateField.sum('quantity')`] },
]

/** Live in production (registerdesk-c91a3) with no query in this tree. Declared so a full
 *  `firebase deploy --only firestore:indexes` never offers to delete them. */
const PRODUCTION_ONLY_PRESERVED = [
  idx('liveChatConversations', ['adminUnread', A], ['lastMessageAt', D]),
  idx('liveChatConversations', ['status', A], ['lastMessageAt', D]),
  idx('liveChatConversations', ['workspaceUid', A], ['lastMessageAt', D]),
  idx('liveChatConversations', ['workspaceUid', A], ['status', A], ['lastMessageAt', D]),
]

/** Pre-existing exact duplicates; harmless (the CLI de-duplicates) and not grown by this change. */
const KNOWN_DUPLICATES = new Set([
  idx('registrations', ['organizerUid', A], ['registeredAt', D]),
  idx('registrations', ['organizerUid', A], ['eventSlug', A], ['status', A]),
])

describe('Firestore index gap closure', () => {
  for (const r of REQUIRED) {
    it(`${r.id}: the query still has this shape and the exact index is declared`, () => {
      const src = read(r.file)
      for (const q of r.query) expect(src, `${r.file} no longer contains: ${q}`).toContain(q)
      expect(SIGS.has(r.index), `missing index ${r.index}`).toBe(true)
    })
  }

  it('the four production-only liveChatConversations indexes are preserved', () => {
    for (const s of PRODUCTION_ONLY_PRESERVED) expect(SIGS.has(s), `missing ${s}`).toBe(true)
  })

  it('no new exact duplicates', () => {
    const seen = new Map<string, number>()
    for (const i of INDEXES) seen.set(sig(i), (seen.get(sig(i)) ?? 0) + 1)
    const dupes = [...seen].filter(([, n]) => n > 1).map(([s]) => s)
    expect(dupes.filter(s => !KNOWN_DUPLICATES.has(s))).toEqual([])
  })

  it('every entry is a well-formed composite index', () => {
    for (const i of INDEXES) {
      const fields = i.fields.filter(f => f.fieldPath !== '__name__')
      expect(i.collectionGroup, sig(i)).toBeTruthy()
      expect(['COLLECTION', 'COLLECTION_GROUP'], sig(i)).toContain(i.queryScope)
      expect(fields.length, `single-field entry ${sig(i)}`).toBeGreaterThanOrEqual(2)
      for (const f of fields) {
        expect(Boolean(f.order || f.arrayConfig || f.vectorConfig), `${sig(i)} · ${f.fieldPath}`).toBe(true)
        if (f.order) expect([A, D]).toContain(f.order)
      }
    }
  })
})
