// RD-E360-P6 · Event 360 Reports — the pure report, its parameters, the file writer, and source contracts.
//
//   • the report: every figure is the reader's own; a figure that could not be read is null, never 0; recorded, estimated
//     and unsettled money are labelled apart
//   • parameters: periods and filters are refused when wrong, never replaced or ignored
//   • CSV: numbers stay numbers, text cannot become a formula, the file states its filters and row count
//   • source: Super Admin gate, audit before release, no writes, no attendee data, no polling, the tab in the URL

import { describe, it, expect, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

vi.mock('@/lib/firebase/admin', () => ({ adminDb: {}, adminAuth: {} }))

import {
  buildReportSections, counterDifferences, describeFilters, parseExportRequest, parseReportRange, type ReportFacts, type ReportLine,
} from '@/lib/admin/event360ReportModel'
import { istTime, reportCsv } from '@/lib/admin/event360Reports'
import { serviceRestrictionsFrom } from '@/lib/events/serviceRestrictions'
import type { EventAnalytics } from '@/lib/analytics/eventAnalytics'
import type { Event360Services } from '@/lib/admin/event360Services'

const ROOT = path.resolve(__dirname, '../..')
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), 'utf8')
const code = (p: string) => read(p).replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1')
const get = (o: Record<string, string>) => (k: string) => o[k] ?? null

const ok = (paise: number) => ({ ok: true as const, paise })
const gone = { ok: false as const, reason: 'query_failed' as const }
const channel = (sent: number | null) => ({ sent, delivered: 1, failed: 2, unknown: 3, queued: 4, skipped: 5 })

const analytics = (over: Record<string, unknown> = {}) => ({
  kpis: { registrations: 20, confirmed: 12, pending: 3, cancelled: 2, rejected: 1, waitlisted: 2, paid: 8, paidCharged: 10, free: 4, paymentPending: 5, refunded: 1, refundPending: 1, checkedIn: 9, conversionPct: null, capacity: 50, capacityUsedPct: null, remaining: null },
  financial: {
    confirmedRevenuePaise: ok(120_000), netRevenuePaise: gone, grossPaise: ok(100_050), platformFeePaise: ok(5_000), gstPaise: ok(900), gatewayFeePaise: ok(2_000),
    netPaise: ok(92_150), refundsPaise: gone, refundCount: null, communicationCostPaise: ok(0), profitEstimatePaise: gone, intelligence: {},
  },
  communicationCounts: { email: channel(7), whatsapp: channel(null), total: null },
  reminders: null, certificates: { issued: 6, downloaded: null },
  couponPerformance: { totalCoupons: 1, redeemableCoupons: 0, totalRedemptions: 2, totalDiscountPaise: 0, discountUnavailable: true, rows: [{ code: 'EARLY', uses: 2 }] },
  passSales: [{ label: '10K', value: 12 }],
  ...over,
}) as unknown as EventAnalytics

const line = { source: 'ledger', purchased: 10, carriedIn: 2, carriedOut: 1, refunded: 3, consumed: 4, available: 4, refundable: null, paidPaise: 500, problem: null, balanced: true }
const services = {
  allowances: { whatsapp: line, certificates: { ...line, source: 'none' }, media: line, print_badges: line },
  media: { ok: true, summary: { galleries: [], totals: { galleries: 1, albums: 2, photos: 30, bytesStored: 4096 }, truncated: false } },
} as unknown as Event360Services

const facts: ReportFacts = {
  counts: { payments: { paid: 10, created: 4, failed: 0, registration_failed: null }, refunds: { processed: 1, linked: 0, recorded: 0, unlinked: 0, failed: 2, reviewOpen: 1 } },
  refundRequests: null,
  settlement: { pending: { count: 3, netPaise: 30_000, exact: true }, held: { count: 0, netPaise: 0, exact: true }, released: { count: null, netPaise: null, exact: false } },
  restrictions: serviceRestrictionsFrom({ serviceRestrictions: { whatsapp: { restricted: true, reason: 'secret reason' } } }),
  calculatedAt: '2026-12-20T00:00:00.000Z',
}
const build = (a = analytics(), s: Event360Services | null = services, f = facts) => {
  const sections = buildReportSections({ a, services: s, facts: f })
  const all = new Map<string, ReportLine>(sections.flatMap(x => x.lines.map(l => [`${x.key}|${l.metric}`, l] as const)))
  return { sections, v: (k: string) => { if (!all.has(k)) throw new Error(`no line ${k}`); return all.get(k)! } }
}

describe('the report', () => {
  it('covers the ten areas, once each, with no repeated line inside an area', () => {
    const { sections } = build()
    expect(sections.map(s => s.key)).toEqual(['registrations', 'attendance', 'payments', 'money', 'refunds', 'communication', 'certificates_media', 'services', 'coupons_passes', 'restrictions'])
    for (const s of sections) expect(new Set(s.lines.map(l => l.metric)).size, s.key).toBe(s.lines.length)
  })

  it('carries each reader’s figure unchanged', () => {
    const { v } = build()
    expect(v('registrations|All registrations').value).toBe(20)
    expect(v('registrations|Confirmed (successful)').value).toBe(12)
    expect(v('attendance|Not checked in').value).toBe(3)
    expect(v('attendance|Attendance')).toMatchObject({ value: 75, unit: 'percent' })
    expect(v('payments|Payment attempts: failed').value).toBe(0)
    expect(v('money|Gross collected').value).toBe(100_050)
    expect(v('refunds|Refund ledger: failed').value).toBe(2)
    expect(v('communication|Email: skipped').value).toBe(5)
    expect(v('certificates_media|Photo storage used')).toMatchObject({ value: 4096, unit: 'bytes' })
    expect(v('services|WhatsApp messages: moved out or refunded').value).toBe(4)
    expect(v('services|Certificates').value).toBe('None bought')
    expect(v('coupons_passes|Coupon EARLY: redemptions').value).toBe(2)
  })

  it('a figure that could not be read is null — never 0 — and a real 0 stays 0', () => {
    const { v } = build()
    for (const k of ['payments|Payment attempts: ended without a registration', 'money|Completed refunds', 'money|Estimated profit', 'refunds|Refund requests: pending',
      'communication|WhatsApp: attempted', 'communication|Reminders sent', 'certificates_media|Certificates downloaded', 'coupons_passes|Coupon discount given',
      'money|Released to the organizer’s balance: organizer net']) expect(v(k).value, k).toBeNull()
    expect(v('money|Communication cost').value).toBe(0)
    expect(v('money|On hold: organizer net').value).toBe(0)
    const none = build(analytics({ financial: undefined, communicationCounts: null, certificates: null, couponPerformance: undefined }), null, { ...facts, restrictions: null })
    expect(none.v('money|Gross collected').value).toBeNull()
    expect(none.v('services|WhatsApp messages: bought').value).toBeNull()
    expect(none.v('certificates_media|Galleries').value).toBeNull()
    expect(none.v('restrictions|Service restrictions').value).toBeNull()
  })

  it('recorded, estimated and unsettled money are told apart', () => {
    const { v } = build()
    expect(v('money|Gross collected').basis).toBe('recorded')
    expect(v('money|Gateway fee').basis).toBe('part_estimate')
    expect(v('money|Estimated profit').basis).toBe('estimate')
    expect(v('money|Not yet released: organizer net').basis).toBe('unsettled')
    expect(v('money|On hold: organizer net').basis).toBe('unsettled')
  })

  it('attendance is not invented: nobody confirmed, or more check-ins than confirmed', () => {
    const a = analytics() as unknown as { kpis: Record<string, number> }
    const none = build({ ...a, kpis: { ...a.kpis, confirmed: 0, checkedIn: 0 } } as unknown as EventAnalytics)
    expect(none.v('attendance|Attendance').value).toBe('Nobody confirmed yet')
    const more = build({ ...a, kpis: { ...a.kpis, confirmed: 2, checkedIn: 5 } } as unknown as EventAnalytics)
    expect(more.v('attendance|Not checked in').value).toBeNull()
  })

  it('restrictions are stated, the Super Admin’s reason is not', () => {
    const { sections, v } = build()
    expect(v('restrictions|WhatsApp').value).toBe('Restricted by admin')
    expect(v('restrictions|Email').value).toBe('No restriction')
    expect(JSON.stringify(sections)).not.toContain('secret reason')
  })

  it('says when the Overview counters and the counted records differ, and only then', () => {
    const k = { confirmed: 12, checkedIn: 9, cancelled: null }
    expect(counterDifferences(k, { totalRegistrations: 12, checkedIn: 9, cancelled: 4, statsComplete: true })).toEqual([])
    expect(counterDifferences(k, { totalRegistrations: 11, checkedIn: 9, cancelled: 4, statsComplete: true })).toEqual([{ label: 'Confirmed', overview: 11, counted: 12 }])
    expect(counterDifferences(k, { totalRegistrations: 11, checkedIn: 0, cancelled: 0, statsComplete: false })).toEqual([])
  })
})

describe('parameters', () => {
  it('periods: presets, at most 90 real days, never replaced by a default', () => {
    expect(parseReportRange(get({}))).toMatchObject({ ok: true, range: { preset: '30d' } })
    expect(parseReportRange(get({ range: 'custom', from: '2026-10-01', to: '2026-12-29' }))).toMatchObject({ ok: true })
    for (const bad of [{ range: '365d' }, { range: 'custom' }, { range: 'custom', from: '2026-02-31', to: '2026-03-01' }, { range: 'custom', from: '2026-12-02', to: '2026-12-01' }, { range: 'custom', from: '2026-10-01', to: '2026-12-30' }]) {
      expect(parseReportRange(get(bad as Record<string, string>)).ok, JSON.stringify(bad)).toBe(false)
    }
  })
  it('a filter the export does not have is refused', () => {
    expect(parseExportRequest('summary', get({ from: '2026-12-01' }))).toMatchObject({ ok: false, field: 'from' })
    expect(parseExportRequest('daily', get({ status: 'failed' }))).toMatchObject({ ok: false, field: 'status' })
    expect(parseExportRequest('refunds', get({ provider: 'razorpay' }))).toMatchObject({ ok: false, field: 'provider' })
    expect(parseExportRequest('payments', get({ range: '7d' }))).toMatchObject({ ok: false, field: 'range' })
    expect(parseExportRequest('payments', get({ status: 'refunded' }))).toMatchObject({ ok: false, field: 'status' })
  })
  it('filters in words', () => {
    const words = (d: Parameters<typeof parseExportRequest>[0], o: Record<string, string>) => { const r = parseExportRequest(d, get(o)); return r.ok ? describeFilters(r.req) : r.error }
    expect(words('summary', {})).toBe('Whole event, all time')
    expect(words('daily', { range: '7d' })).toBe('Last 7 days, India time')
    expect(words('payments', { status: 'held', from: '2026-12-01' })).toBe('Status: Held for reconciliation · All gateways · 2026-12-01 to now, India time')
    expect(words('refunds', {})).toBe('All statuses · All dates')
  })
})

describe('the file', () => {
  it('numbers stay numbers, unread money is empty, text cannot become a formula', () => {
    const csv = reportCsv({
      id: 'x', title: 'x', columns: [{ key: 't', label: 'Text', type: 'text' }, { key: 'm', label: 'Money', type: 'money' }, { key: 'n', label: 'N', type: 'number' }],
      rows: [{ t: '=HYPERLINK("http://x")', m: 123_456, n: -2 }, { t: 'a,b', m: null, n: 0 }], summary: [{ label: 'Rows', value: 2, type: 'number' }],
    })
    expect(csv.charCodeAt(0)).toBe(0xfeff)
    expect(csv.slice(1).split('\r\n')).toEqual(['Text,Money,N', `"'=HYPERLINK(""http://x"")",1234.56,-2`, '"a,b",,0', '', 'Rows,2', ''])
  })
  it('times are India time', () => {
    expect(istTime('2026-12-01T20:00:00.000Z')).toBe('2026-12-02 01:30')
    expect(istTime(null)).toBeNull()
  })
})

describe('source contracts', () => {
  const R = 'app/api/admin/events/[slug]/reports'
  const get_ = code(`${R}/route.ts`), exp = code(`${R}/export/route.ts`), lib = code('lib/admin/event360Reports.ts')
  const D = 'app/(admin)/admin/events/[slug]/'
  const page = code(`${D}PageClient.tsx`), ui = code(`${D}ReportSections.tsx`)

  it('both routes: Super Admin first, slug checked, owner from the event record, never from the caller', () => {
    for (const src of [get_, exp]) {
      expect(src.indexOf('requireSuperAdmin(req)')).toBeGreaterThan(-1)
      expect(src.indexOf('requireSuperAdmin(req)')).toBeLessThan(src.indexOf('E360_ID_RE.test(slug)'))
      expect(src).toContain('financeScope(slug)')
      expect(src).not.toMatch(/organizerUid[^\n]*(searchParams|body)/)
    }
  })
  it('export: reason, build, AWAITED audit, then the file', () => {
    const order = ['checkReason(', 'await buildReportExport(', 'await logAdminAction(', 'return new Response(new Uint8Array'].map(x => exp.indexOf(x))
    expect(order.every(i => i > -1)).toBe(true)
    expect([...order].sort((a, b) => a - b)).toEqual(order)
    expect(read('lib/admin/auditConstants.ts')).toContain("'event.report_export'")
  })
  it('the reader writes nothing, scans no registration and reads no attendee field', () => {
    expect(lib).not.toMatch(/\.(set|update|delete|create|add)\(|runTransaction|batch\(\)/)
    expect(lib).not.toMatch(/collection\('registrations'\)|attendee|\bemail:|phone/)
  })
  it('the UI never polls, and reuses the attendee export rather than a second one', () => {
    for (const src of [page, ui]) expect(src).not.toMatch(/setInterval|onSnapshot|refreshInterval|visibilitychange/)
    expect(ui).toContain('<AttendeeExportDialog')
    expect(ui).not.toContain('attendees/export')
  })
  it('six tabs; the open one is in the URL; Refresh re-reads every tab’s data; a failed Overview offers Retry', () => {
    expect(page.match(/\{ key: '\w+',\s+label: '/g)).toHaveLength(6)
    expect(page).toContain("params.get('tab')")
    expect(page).toMatch(/window\.history\.pushState/)
    expect(page).toMatch(/refreshAll[\s\S]{0,300}resetServices\(\)/)
    expect(page).toMatch(/<AttendeesWorkspace key=\{refreshKey\}/)
    expect(page).toMatch(/<GovernanceWorkspace key=\{refreshKey\}/)
    expect(page).toMatch(/overviewErr && \([\s\S]{0,400}Retry/)
  })
  it('no link from the event page to an unfiltered finance page', () => {
    for (const f of ['PageClient.tsx', 'ServiceSections.tsx', 'FinanceSections.tsx', 'ReportSections.tsx']) {
      expect(code(D + f), f).not.toMatch(/href="\/admin\/finance/)
    }
  })
})
