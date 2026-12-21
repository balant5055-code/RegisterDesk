// RD-E360-P2 · Event 360 Operations + Business — the pure model and the source contracts.
//
// The model (lib/admin/event360ServicesModel.ts) holds every figure's arithmetic; the routes and readers are
// checked here for their gates, scoping and bounds by reading their source, and end to end on the emulator
// (tests/emulator/event360Services.emu.test.ts).

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  availableOf, allowanceBreakdown, usedPercent, whatsappReconciliation, refundSummary, refundRequestRow,
  mediaSummary, formatBytes, usageRow, pageOf, REFUND_REQUEST_STATES,
} from '@/lib/admin/event360ServicesModel'

const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8')
const code = (p: string) => read(p).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')

const figures = (o: Partial<Parameters<typeof allowanceBreakdown>[0] & object> = {}) => ({
  purchased: 100, used: 40, remaining: 50, carriedIn: 0, carriedOut: 0, refunded: 10, refundableUnits: 50, paidPaise: 11_800, problem: null, ...o,
})

describe('allowance arithmetic', () => {
  it('available = purchased + carried in − used − carried out − refunded, never below zero', () => {
    expect(availableOf({ purchased: 100, consumed: 40, carriedIn: 20, carriedOut: 5, refunded: 10 })).toBe(65)
    expect(availableOf({ purchased: 10, consumed: 40, carriedIn: 0, carriedOut: 0, refunded: 0 })).toBe(0)
    expect(availableOf({ purchased: 10, consumed: null, carriedIn: 0, carriedOut: 0, refunded: 0 })).toBeNull()
  })

  it('prefers the event Wallet figures, and checks every unit is accounted for', () => {
    const b = allowanceBreakdown(figures(), { purchased: 999, consumed: 999, carriedIn: 0, carriedOut: 0, refunded: 0 })
    expect(b).toMatchObject({ source: 'figures', purchased: 100, consumed: 40, available: 50, refunded: 10, refundable: 50, paidPaise: 11_800, balanced: true })
    expect(allowanceBreakdown(figures({ remaining: 70 }), null).balanced).toBe(false)
  })

  it('falls back to the raw ledger line, with no refundable / paid figure invented', () => {
    const b = allowanceBreakdown(null, { purchased: 50, consumed: 20, carriedIn: 10, carriedOut: 0, refunded: 0 })
    expect(b).toMatchObject({ source: 'ledger', purchased: 50, carriedIn: 10, consumed: 20, available: 40, refundable: null, paidPaise: null, balanced: true })
  })

  it('no ledger line ⇒ "none" (nothing allocated) — distinct from a line with zero left', () => {
    expect(allowanceBreakdown(null, null).source).toBe('none')
    expect(allowanceBreakdown(null, { purchased: 5, consumed: 5, carriedIn: 0, carriedOut: 0, refunded: 0 })).toMatchObject({ source: 'ledger', available: 0 })
  })

  it('media use is not a ledger counter: consumed stays unknown, never 0', () => {
    const b = allowanceBreakdown(null, { purchased: 500, consumed: null, carriedIn: 0, carriedOut: 0, refunded: 0 })
    expect(b.consumed).toBeNull(); expect(b.available).toBeNull(); expect(b.balanced).toBeNull()
    expect(usedPercent(b)).toBeNull()
  })

  it('used % is of the units the event actually had; nothing to use ⇒ null', () => {
    expect(usedPercent(allowanceBreakdown(null, { purchased: 100, consumed: 45, carriedIn: 0, carriedOut: 0, refunded: 10 }))).toBe(50)
    expect(usedPercent(allowanceBreakdown(null, { purchased: 10, consumed: 0, carriedIn: 0, carriedOut: 0, refunded: 10 }))).toBeNull()
    expect(usedPercent(allowanceBreakdown(null, { purchased: 10, consumed: 30, carriedIn: 0, carriedOut: 0, refunded: 0 }))).toBe(100)
  })

  it('garbage counters read as 0, never NaN or negative', () => {
    const b = allowanceBreakdown(null, { purchased: -5 as number, consumed: Number.NaN, carriedIn: 2.7, carriedOut: 0, refunded: 0 })
    expect(b).toMatchObject({ purchased: 0, consumed: 0, carriedIn: 2, available: 2 })
  })
})

describe('WhatsApp: allowance use is set beside delivery, never merged with it', () => {
  const wa = { sent: 120, delivered: 100, failed: 5, unknown: 3, queued: 2, skipped: 1 }
  it('attempted − units used is the difference, explained by how each was funded', () => {
    const r = whatsappReconciliation(100, wa)
    expect(r).toMatchObject({ unitsConsumed: 100, attempted: 120, delivered: 100, failed: 5, unknown: 3, difference: 20, deliveryRate: 83 })
    expect(r.explanation).toMatch(/communication balance/)
  })
  it('more units than attempts, equal, no allowance, and unreadable delivery each say so', () => {
    expect(whatsappReconciliation(130, wa).explanation).toMatch(/more allowance unit.*message log/)
    expect(whatsappReconciliation(120, wa).explanation).toMatch(/exactly one/)
    expect(whatsappReconciliation(null, wa)).toMatchObject({ difference: null })
    expect(whatsappReconciliation(null, wa).explanation).toMatch(/no WhatsApp allowance/)
    expect(whatsappReconciliation(50, null)).toMatchObject({ attempted: null, delivered: null, difference: null, deliveryRate: null })
  })
  it('no attempts ⇒ no delivery rate (not 0%)', () => {
    expect(whatsappReconciliation(0, { ...wa, sent: 0, delivered: 0 }).deliveryRate).toBeNull()
  })
})

describe('refund status calculations', () => {
  const byStatus = { pending_review: 2, approved: 1, processing: 3, processed: 7, rejected: 4, failed: 1 }
  it('pending = review + approved + processing; completed = processed', () => {
    expect(refundSummary(byStatus, { open: 2, review: 1, closed: 5 })).toEqual({
      requests: 18, pending: 6, completed: 7, failed: 1, rejected: 4, openFailures: 3, closedFailures: 5,
    })
  })
  it('an unreadable count makes its totals unknown, never a smaller number', () => {
    const s = refundSummary({ ...byStatus, approved: null }, { open: null, review: 1, closed: null })
    expect(s.pending).toBeNull(); expect(s.requests).toBeNull(); expect(s.completed).toBe(7)
    expect(s.openFailures).toBeNull()
  })
  it('the six statuses are exactly the refund-request lifecycle', () => {
    expect(REFUND_REQUEST_STATES).toEqual(['pending_review', 'approved', 'processing', 'processed', 'rejected', 'failed'])
    expect(read('lib/refunds/refundRequests.ts')).toContain("['pending_review', 'approved', 'processing', 'processed', 'rejected', 'failed']")
  })
  it('a refund request row carries no attendee personal data or payment ids', () => {
    const row = refundRequestRow({
      requestId: 'r1', registrationId: 'reg1', status: 'processed', refundType: 'full', requestedPaise: 100, approvedPaise: 100,
      createdAt: null, completedAt: null, failedAt: null, failureReason: null,
      attendeeName: 'Private Person', attendeeEmail: 'p@example.com', paymentId: 'pay_1', orderId: 'order_1', reason: 'r',
    } as never)
    expect(Object.keys(row).sort()).toEqual(['approvedPaise', 'completedAt', 'createdAt', 'failedAt', 'failureReason', 'refundType', 'registrationId', 'requestId', 'requestedPaise', 'status'])
    expect(JSON.stringify(row)).not.toMatch(/Private Person|p@example|pay_1|order_1/)
  })
})

describe('photo count and storage bytes stay separate', () => {
  it('sums each counter into its own total', () => {
    const m = mediaSummary([
      { galleryId: 'g1', name: 'Finish line', assetCount: 120, albumCount: 3, bytesStored: 5_000_000 },
      { galleryId: 'g2', name: '', assetCount: 30, albumCount: 0, bytesStored: 1_000_000 },
    ], 200)
    expect(m.totals).toEqual({ galleries: 2, albums: 3, photos: 150, bytesStored: 6_000_000 })
    expect(m.galleries[1].name).toBe('Untitled gallery')
    expect(m.truncated).toBe(false)
    expect(mediaSummary(Array.from({ length: 3 }, () => ({})), 3).truncated).toBe(true)
  })
  it('formats bytes, and never formats a missing size as 0', () => {
    expect(formatBytes(512)).toBe('512 B'); expect(formatBytes(1536)).toBe('1.5 KB'); expect(formatBytes(5 * 1024 ** 3)).toBe('5.0 GB')
    expect(formatBytes(null)).toBe('—'); expect(formatBytes(-1)).toBe('—')
  })
})

describe('usage history rows and paging', () => {
  it('a usage row never carries its unit key; unknown services are "other"', () => {
    const r = usageRow(0, 'p0', { service: 'whatsapp', quantity: 2, source: 'confirmation', unitKey: 'reg_secret' }, null)
    expect(r).toEqual({ rowId: 'p0-0', service: 'whatsapp', quantity: 2, source: 'confirmation', createdAt: null })
    expect(usageRow(1, 'p0', { service: 'sms' }, null)).toMatchObject({ service: 'other', quantity: 1, source: null })
  })
  it('pages a bounded list and clamps the page number', () => {
    const rows = Array.from({ length: 19 }, (_, i) => i)
    expect(pageOf(rows, 1, 8)).toEqual({ rows: [0, 1, 2, 3, 4, 5, 6, 7], page: 1, pages: 3 })
    expect(pageOf(rows, 3, 8).rows).toEqual([16, 17, 18])
    expect(pageOf(rows, 99, 8).page).toBe(3); expect(pageOf(rows, -1, 8).page).toBe(1)
    expect(pageOf([], 1, 8)).toEqual({ rows: [], page: 1, pages: 1 })
  })
})

describe('routes: permissions, scoping and bounded reads (source contracts)', () => {
  const services = code('app/api/admin/events/[slug]/services/route.ts')
  const refunds = code('app/api/admin/events/[slug]/refunds/route.ts')
  const reader = code('lib/admin/event360Services.ts')
  const wallet = code('lib/admin/walletManagementService.ts')

  it('both routes are Super Admin only, GET only, validate the id first and never cache', () => {
    for (const [name, src] of [['services', services], ['refunds', refunds]] as const) {
      expect(src, name).toContain('await requireSuperAdmin(req)')
      expect(src, name).toMatch(/E360_ID_RE\.test\(slug\)\) return NextResponse\.json\(\{ error: 'Invalid event\.' \}, \{ status: 400/)
      expect(src, name).not.toMatch(/export async function (POST|PATCH|PUT|DELETE)/)
      expect(src, name).toContain("'Cache-Control': 'no-store'")
    }
  })

  it('reads nothing collection-wide: every query is keyed to the event and limited', () => {
    expect(reader).toContain(".where('eventSlug', '==', slug)")
    expect(reader).toMatch(/page\.limit\(REFUND_PAGE \+ 1\)/)
    expect(reader).toMatch(/\.limit\(USAGE_PAGE \+ skip \+ 1\)/)
    expect(reader).toContain('listGalleries(id.owner, draftId)')
    // Every query in the reader is an aggregate (count) or carries a limit — no unbounded .get().
    for (const q of reader.match(/adminDb\.collection\([^)]*\)(?:\.[a-zA-Z]+\([^)]*\))*/g) ?? []) {
      if (/\.doc\(/.test(q)) continue
      expect(q).toMatch(/where\(|orderBy\(/)
    }
  })

  it('a ledger, usage page or gallery list is read only for the event owner', () => {
    expect(reader).toMatch(/l\.organizerUid === owner \? l : null/)
    expect(services).toContain('(l.data() as ServiceLedgerDoc).organizerUid !== id.owner')
    expect(reader).toContain('detail.organizerUid !== id.owner')
  })

  it('a refund-request cursor from another event is never followed', () => {
    expect(reader).toContain('(c.data() as Rec).eventSlug === slug')
  })

  it('Wallet Management lists only the event owner’s service requests, and says when a list is capped', () => {
    expect(wallet).toContain('reqSnap.docs.filter(d => ownedBy(d, owner))')
    expect(wallet).toContain('inSnap.docs.filter(d => ownedBy(d, owner))')
    expect(wallet).toContain('ordersTruncated: ordersSnap.size >= 100')
  })

  it('nothing in Phase 2 writes: no set/update/delete/transaction in the readers or routes', () => {
    for (const src of [services, refunds, reader]) expect(src).not.toMatch(/(?<!headers)\.(set|update|delete|create)\(|runTransaction|batch\(\)/)
  })

  it('the Operations placeholder is gone and badge purchases are not enabled', () => {
    const page = code('app/(admin)/admin/events/[slug]/PageClient.tsx')
    expect(page).not.toContain('Managed per workspace')
    expect(page).toContain('badgeSummary(services)')
    const ui = code('app/(admin)/admin/events/[slug]/ServiceSections.tsx')
    expect(ui).not.toMatch(/print-badges\/purchase|purchaseBadges|method: 'POST'/)
  })
})
