// RD-SRCH-NTF WP2 · CP5 — the Super Admin purchase-email review panel (owner decision 2026-11-29).
//
// Before this panel, a review item could only be resolved by a hand-made POST: nothing in the admin UI called
// /api/admin/purchase-email-reviews, and the bell item linked to a page that never showed reviews, so the Platform
// Monitor warning `purchase_email_reviews_open` could not be cleared from the app. These pin:
//   • the panel exists, reads and resolves ONLY through that route, and is mounted where the bell item links;
//   • it applies the route's own attestation rules (operatorConfirmed + a note of ≥ 10 chars for a manual re-send);
//   • it never sends, and its rows carry no address and no stored error text;
//   • its reason labels cover every reason the recovery can record.
//
// The panel is a client component (it loads the browser Firebase SDK), so it is read as SOURCE here, never imported.

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8')
const code = (p: string) => read(p).split('\n').filter(l => !/^\s*(\/\/|\*|\/\*|\{\/\*)/.test(l)).join('\n')
const between = (s: string, from: string, to: string) => s.slice(s.indexOf(from), s.indexOf(to, s.indexOf(from)))
const keysOf = (block: string) => [...block.matchAll(/^\s+([a-zA-Z_]+)\??:/gm)].map(m => m[1])

const PANEL = 'app/(admin)/admin/wallet-management/PurchaseEmailReviews.tsx'
const PAGE  = 'app/(admin)/admin/wallet-management/PageClient.tsx'
const ROUTE = 'app/api/admin/purchase-email-reviews/route.ts'

describe('purchase-email review panel', () => {
  it('reads and resolves only through the Super Admin review route, and never sends anything', () => {
    const p = code(PANEL)
    expect(p).toContain("fetch('/api/admin/purchase-email-reviews'")
    expect(p.match(/fetch\(/g)).toHaveLength(1)
    expect(p).not.toMatch(/outbox|sendEmail|notifications\/|engine/i)
    expect(p).toContain('authorization: `Bearer ${token}`')
    expect(p).toContain("cache: 'no-store'")
  })

  it("a manual re-send is an explicit attestation with the route's own limits; acknowledge needs no note", () => {
    const p = code(PANEL)
    expect(p).toMatch(/resolution === 'resent_manually' \? \{ operatorConfirmed: true \} : \{\}/)
    expect(p).toMatch(/await confirm\(\{[\s\S]*?OUTSIDE RegisterDesk/)
    expect(p).toContain('note.length < MIN_ATTESTATION_NOTE')
    const min = Number(/export const MIN_ATTESTATION_NOTE = (\d+)/.exec(read(PANEL))?.[1])
    const max = Number(/export const MAX_NOTE = (\d+)/.exec(read(PANEL))?.[1])
    const r = code(ROUTE)
    expect(min).toBe(10)
    expect(r).toContain(`const MIN_ATTESTATION = ${min}`)
    expect(r).toContain(`const MAX_NOTE = ${max}`)
    expect(r).toContain("const RESOLUTIONS = ['acknowledged', 'resent_manually'] as const")
  })

  it('a row carries ids, reason, time and an error COUNT only — no address, no stored error text', () => {
    const row = between(read(PANEL), 'export interface PurchaseEmailReviewRow', '/** Plain-language reasons')
    expect(keysOf(row).sort()).toEqual(['adminErrorCount', 'detectedAt', 'eventId', 'orderId', 'reason'])
    expect(code(PANEL)).not.toMatch(/row\.(email|to|recipients?|errors|lastError|address)\b/)
  })

  it('has a label for every reason the recovery records', () => {
    const labels = keysOf(between(read(PANEL), 'export const REVIEW_REASON_LABEL', '/** The route'))
    const reasons = keysOf(between(read('lib/notifications/purchaseRecovery.ts'), 'const REVIEW_TEXT', '/** The review feed item'))
    expect(reasons.length).toBeGreaterThanOrEqual(5)
    expect(labels.sort()).toEqual(reasons.sort())
  })

  it('is mounted on the Reconciliation tab, and the review bell item links there', () => {
    const page = code(PAGE)
    expect(page).toContain("import PurchaseEmailReviews from './PurchaseEmailReviews'")
    expect(between(page, 'function ReconciliationTab', '</div>\n  )')).toContain('<PurchaseEmailReviews />')
    expect(page).toContain("{ value: 'reconciliation', label: 'Reconciliation' }")
    expect(page).toContain("isTab(searchParams.get('tab'))")
    expect(read('lib/notifications/purchaseRecovery.ts')).toContain("href: '/admin/wallet-management?tab=reconciliation'")
  })
})
