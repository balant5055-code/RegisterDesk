// M2-11 — the donation receipt PDF (lib/donations/receiptPdf) is laid out without ANY text colliding: section headings,
// field labels, values (including wrapped long values), the large amount, the 80G block and the footer. Measured from the
// generated PDF itself: every text run's box is [x, x+width] × [baseline − descent, baseline + cap height] in its real
// font (Helvetica), and no two boxes may intersect. (The shared findLayoutProblems helper only catches runs on the SAME
// baseline — the M2-8 defect was headings 2–3 pt ABOVE their labels, which it could not see.)
//
// Also: long values wrap (never silently cut), missing optional fields are omitted (never "undefined", never a
// placeholder), a missing amount is never printed as "INR NaN", and the page's own contrast fix is measured on the real
// Tailwind colours (src/app receipt page + node_modules/tailwindcss/theme.css).

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { PDFDocument } from 'pdf-lib'
import { readPdfGeometry, geometryText, findLayoutProblems, type TextRun } from '../helpers/pdfGeometry'
import { generateReceiptPdf, type ReceiptPdfParams } from '@/lib/donations/receiptPdf'

const W = 595, H = 842, MARGIN = 44, FOOTER_H = 32
const base = (o: Partial<ReceiptPdfParams> = {}): ReceiptPdfParams => ({
  receiptNumber: 'RD-DON-202610-000001', donorName: 'Asha Raman', donorEmail: 'asha@example.test',
  campaignTitle: 'Clean Coast Fund', organizerName: 'Coastal Trust', amountRupees: 1500, transactionId: 'pay_M211TEST',
  paidAt: new Date('2026-10-20T05:00:10Z'), is80G: false, ...o,
})
const LONG = {
  donorName:     'Venkatasubramanian Raghunathan Krishnamoorthy Balasubramaniam Iyer',
  donorEmail:    'venkatasubramanian.raghunathan.krishnamoorthy@long-example-domain.test',
  campaignTitle: 'The Extraordinarily Long Annual International Coastal Clean-up and Community Wellness Fundraiser 2099 Edition for Beaches',
  organizerName: 'Chennai Coastal Communities Environmental Trust and Volunteer Network Foundation (Registered Charitable Society)',
}
const G80 = { is80G: true, organizerPan: 'AAATC1234F', reg80GNumber: 'AAATC1234FF20214', reg80GCertExpiry: '2029-03-31' }

// Helvetica: cap height 718/1000, descender 207/1000
const box = (r: TextRun) => ({ x0: r.x, x1: r.x + r.width, y0: r.y - 0.207 * r.size, y1: r.y + 0.718 * r.size })
function collisions(runs: TextRun[]): string[] {
  const out: string[] = []
  for (let i = 0; i < runs.length; i++) for (let j = i + 1; j < runs.length; j++) {
    const a = box(runs[i]), b = box(runs[j])
    if (a.x0 < b.x1 - 0.5 && b.x0 < a.x1 - 0.5 && a.y0 < b.y1 - 0.5 && b.y0 < a.y1 - 0.5) out.push(`"${runs[i].text}" × "${runs[j].text}"`)
  }
  return out
}
const geo = async (p: ReceiptPdfParams) => readPdfGeometry(await generateReceiptPdf(p))
/** Runs in the white content area (the header band and the footer band are checked separately). */
const content = (runs: TextRun[]) => runs.filter(r => r.y < H - 88 && r.y > FOOTER_H)

describe('M2-11 · receipt PDF — no heading / label / value collides with another', () => {
  for (const [name, p] of [
    ['typical receipt', base()],
    ['80G receipt', base(G80)],
    ['long donor, email, campaign and organizer', base(LONG)],
    ['long everything + 80G', base({ ...LONG, ...G80 })],
    ['large amount', base({ amountRupees: 12_34_56_789 })],
  ] as const) {
    it(`${name}: zero box intersections anywhere on the page`, async () => {
      const g = await geo(p)
      expect(collisions(g.runs)).toEqual([])
    })
    it(`${name}: everything inside the margins and above the footer band`, async () => {
      const g = await geo(p)
      expect(findLayoutProblems({ ...g, runs: g.runs.filter(r => r.y > FOOTER_H) }, MARGIN)).toEqual([])
      for (const r of content(g.runs)) expect(r.y - 0.207 * r.size, r.text).toBeGreaterThan(FOOTER_H + 4)
    })
  }

  it('each section heading sits clearly ABOVE its first label (≥ 6 pt of clear space)', async () => {
    const g = await geo(base(G80))
    const at = (t: string) => g.runs.find(r => r.text === t)!
    for (const [heading, label] of [['DONOR', 'NAME'], ['RECEIPT', 'RECEIPT NUMBER'], ['CAMPAIGN', 'CAMPAIGN NAME'], ['PAYMENT', 'AMOUNT DONATED']]) {
      const h = at(heading), l = at(label)
      expect(h, heading).toBeTruthy(); expect(l, label).toBeTruthy()
      const gap = (h.y - 0.207 * h.size) - (l.y + 0.718 * l.size)
      expect(gap, `${heading} → ${label}`).toBeGreaterThanOrEqual(6)
    }
    // and the 28 pt amount clears its label
    const amount = g.runs.find(r => r.text.startsWith('INR') && r.size >= 20)!
    const label = at('AMOUNT DONATED')
    expect((label.y - 0.207 * label.size) - (amount.y + 0.718 * amount.size)).toBeGreaterThanOrEqual(4)
  })
})

describe('M2-11 · long values wrap instead of being silently cut', () => {
  it('the full email, campaign and organizer survive (wrapped over lines), and a truncation is marked', async () => {
    const t = geometryText(await geo(base(LONG))).replace(/\s+/g, ' ')
    // an email has no spaces, so it is hard-split across lines: compare with the line breaks removed
    expect(t.replace(/\s+/g, '')).toContain(LONG.donorEmail)  // previously cut at 30 characters with no marker
    for (const v of [LONG.campaignTitle, LONG.organizerName, LONG.donorName]) {
      const words = v.split(' ')
      // every word that is shown appears in order; anything not shown is marked with "..."
      const shown = words.filter(w => t.includes(w))
      expect(shown.length === words.length || t.includes('...'), v).toBe(true)
      expect(shown.length).toBeGreaterThanOrEqual(Math.min(words.length, 6))
    }
  })
})

describe('M2-11 · missing optional fields and robustness', () => {
  it('missing organizer / transaction id / 80G values: rows omitted, no placeholder, no "undefined"', async () => {
    const p = base({ ...G80, organizerName: '', transactionId: '', organizerPan: undefined, reg80GNumber: undefined, reg80GCertExpiry: undefined })
    const t = geometryText(await geo(p))
    expect(t).not.toMatch(/undefined|null|NaN|\[object Object\]/)
    expect(t).not.toContain('ORGANIZATION')
    expect(t).not.toContain('TRANSACTION ID')
    expect(t).not.toContain('NGO / ORG PAN')
    expect(t).toContain('PAYMENT METHOD')
    expect(collisions((await geo(p)).runs)).toEqual([])
  })
  it('non-string / absent values never throw', async () => {
    const holes = { donorName: undefined, donorEmail: null, campaignTitle: 42, organizerName: undefined, transactionId: null, receiptNumber: undefined } as unknown as Partial<ReceiptPdfParams>
    const bytes = await generateReceiptPdf(base(holes))
    expect(geometryText(await readPdfGeometry(bytes))).not.toMatch(/undefined|null|NaN/)
  })
  it('a missing / invalid amount or date is never printed as "INR NaN" / "Invalid Date"', async () => {
    for (const amountRupees of [NaN, undefined, null, Infinity] as unknown as number[]) {
      const t = geometryText(await geo(base({ amountRupees })))
      expect(t).not.toMatch(/NaN|Infinity|INR\s*$/)
      expect(t).toContain('Amount unavailable')
    }
    const t = geometryText(await geo(base({ paidAt: new Date('nope') })))
    expect(t).not.toContain('Invalid Date')
  })
})

describe('M2-11 · receipt generation still succeeds with the same content', () => {
  it('a valid one-page A4 PDF carrying every field it carried before', async () => {
    const bytes = await generateReceiptPdf(base(G80))
    const doc = await PDFDocument.load(bytes)
    expect(doc.getPageCount()).toBe(1)
    expect(doc.getPage(0).getSize()).toEqual({ width: W, height: H })
    const t = geometryText(await readPdfGeometry(bytes))
    for (const s of ['REGISTERDESK', 'Donation Receipt', 'RD-DON-202610-000001', '20 October 2026', 'DONOR', 'NAME', 'Asha Raman', 'EMAIL', 'asha@example.test',
      'RECEIPT NUMBER', 'DATE', 'CAMPAIGN NAME', 'Clean Coast Fund', 'ORGANIZATION', 'Coastal Trust', 'AMOUNT DONATED', 'INR 1,500', 'TRANSACTION ID', 'pay_M211TEST',
      'PAYMENT METHOD', 'Online (Razorpay)', 'AAATC1234F', 'AAATC1234FF20214', '31 March 2029', 'computer-generated receipt']) {
      expect(t, s).toContain(s)
    }
  })
})

// ─── page contrast (the real Tailwind v4 colours) ────────────────────────────

const THEME = readFileSync(resolve(__dirname, '../../node_modules/tailwindcss/theme.css'), 'utf8')
function color(name: string): [number, number, number] {
  const m = THEME.match(new RegExp(`--color-${name}:\\s*oklch\\(([\\d.]+)% ([\\d.]+) ([\\d.]+)\\)`))!
  const [L, C, h] = [Number(m[1]) / 100, Number(m[2]), Number(m[3])]
  const a = C * Math.cos(h * Math.PI / 180), b = C * Math.sin(h * Math.PI / 180)
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3, mm = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3, s = (L - 0.0894841775 * a - 1.2914855480 * b) ** 3
  const lin = [4.0767416621 * l - 3.3077115913 * mm + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * mm - 0.3413193965 * s, -0.0041960863 * l - 0.7034186147 * mm + 1.7076147010 * s]
  return lin.map(x => Math.min(1, Math.max(0, x))) as [number, number, number]       // linear-light sRGB, gamut-clamped
}
const lum = (c: number[]) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]
const ratio = (fg: string, bg: string) => { const a = lum(color(fg)) + 0.05, b = lum(color(bg)) + 0.05; return Math.max(a, b) / Math.min(a, b) }

describe('M2-11 · receipt page contrast (WCAG 2.1 AA)', () => {
  const page = readFileSync(resolve(__dirname, '../../app/donations/receipt/[receiptId]/page.tsx'), 'utf8').replace(/\r\n/g, '\n')
  it('the measured M2-8 failure is reproduced by the colour maths: orange-600 on orange-50 = 3.38:1', () => {
    expect(ratio('orange-600', 'orange-50')).toBeCloseTo(3.38, 1)
  })
  it('the "Amount donated" label and the date now use orange-700: 4.93:1 ≥ 4.5 (normal text)', () => {
    expect(ratio('orange-700', 'orange-50')).toBeGreaterThanOrEqual(4.5)
    expect(page).toMatch(/<p className="text-xs font-semibold uppercase tracking-wider text-orange-700">\s*Amount Donated/)
    expect(page).toContain('<p className="mt-1 text-sm text-orange-700">{fmtReceiptDate(paidAt)}</p>')
  })
  it('no orange text below AA remains on the amount card; the large amount clears 3:1 (and 4.5:1)', () => {
    const card = page.slice(page.indexOf('{/* Amount */}'), page.indexOf('{/* Details card */}'))
    expect(card).not.toMatch(/text-orange-(50|100|200|300|400|500|600)\b/)
    expect(card).toContain('text-4xl font-bold text-orange-700')
    expect(ratio('orange-700', 'orange-50')).toBeGreaterThanOrEqual(3)
  })
})
