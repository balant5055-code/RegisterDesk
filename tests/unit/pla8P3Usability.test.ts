// PL-A8 — P3 usability fixes. Pure functions + source contracts (no browser rendering is claimed).
import { describe, it, expect, vi } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { formatExactINR } from '@/lib/finance/format'
import { fetchDownload, filenameFrom, downloadErrorMessage, type DownloadDeps } from '@/lib/download/fetchDownload'

const ROOT = process.cwd()
const src = (p: string) => readFileSync(join(ROOT, p), 'utf8')

// ── P3-1 ────────────────────────────────────────────────────────────────────────────────────────────
describe('P3-1 · exact amounts where financial decisions are made', () => {
  it.each([
    [0, '₹0.00'], [1, '₹0.01'], [50, '₹0.50'], [49_950, '₹499.50'], [1_23_45_678, '₹1,23,456.78'],
    [1_00_00_00_000, '₹1,00,00,000.00'], [-1_250, '−₹12.50'], [150.4, '₹1.50'], [Number.NaN, '—'], [Infinity, '—'],
  ])('formatExactINR(%s) → %s', (p, s) => expect(formatExactINR(p)).toBe(s))
  it('trimZeroPaise keeps whole amounts short, never hides paise', () => {
    expect(formatExactINR(50_000, { trimZeroPaise: true })).toBe('₹500')
    expect(formatExactINR(49_950, { trimZeroPaise: true })).toBe('₹499.50')
  })
  it('settlement history + payout modal show exact figures, never the compact form', () => {
    for (const f of ['components/dashboard/finance/SettlementHistoryTable.tsx', 'components/dashboard/finance/RequestSettlementModal.tsx']) {
      expect(src(f), f).toContain('formatExactINR')
      expect(src(f), f).not.toContain('formatCompactINR')
    }
  })
  it('the registration drawer and Organizer 360 no longer round to whole rupees', () => {
    const drawer = src('app/(dashboard)/dashboard/events/[eventId]/registrations/RegistrationsClient.tsx')
    expect(drawer).toMatch(/return formatExactINR\(paise, \{ trimZeroPaise: true \}\)/)
    expect(drawer).not.toMatch(/style: 'currency', currency: 'INR', maximumFractionDigits: 0/)
    const o360 = src('app/(admin)/admin/organizers/[organizerUid]/PageClient.tsx')
    expect(o360).toMatch(/const rupees = \(p: number \| null \| undefined\): string => \(typeof p === 'number' \? formatExactINR\(p\) : '—'\)/)
  })
})

// ── P3-2 ────────────────────────────────────────────────────────────────────────────────────────────
describe('P3-2 · Retry Payment shows the ORDER amount', () => {
  it('the label reads the recovered order, not the pass price re-derived in the browser', () => {
    const rc = src('app/events/[slug]/register/RegisterClient.tsx')
    expect(rc).toContain('`Retry Payment · ${formatPaise(paymentRecovery.order.amount)}`')
    expect(rc).not.toContain('`Retry Payment · ${priceLabel}`')
  })
})

// ── P3-3 ────────────────────────────────────────────────────────────────────────────────────────────
describe('P3-3 · exports never fail silently', () => {
  const okRes = (body = 'a,b\n1,2', headers: Record<string, string> = { 'Content-Disposition': 'attachment; filename="settlements-2026.csv"' }) =>
    new Response(body, { status: 200, headers })
  const deps = (res: Response | Error): DownloadDeps & { saved: Array<{ name: string; size: number }>; calls: number } => {
    const d = {
      saved: [] as Array<{ name: string; size: number }>, calls: 0,
      fetch: async () => { d.calls++; if (res instanceof Error) throw res; return res.clone() },
      save: (b: Blob, name: string) => { d.saved.push({ name, size: b.size }) },
    }
    return d
  }
  it('success → saved under the server filename, with the bearer token', async () => {
    const spy = vi.fn<(u: string, i: RequestInit) => Promise<Response>>(async () => okRes())
    const saved: string[] = []
    const out = await fetchDownload('/x', { token: 'tok', fallbackFilename: 'f.csv' }, { fetch: spy, save: (_b, n) => saved.push(n) })
    expect(out).toEqual({ ok: true, filename: 'settlements-2026.csv' })
    expect(saved).toEqual(['settlements-2026.csv'])
    expect((spy.mock.calls[0][1].headers as Record<string, string>).Authorization).toBe('Bearer tok')
  })
  it('no Content-Disposition → the fallback name', async () => {
    const d = deps(okRes('x', {}))
    expect(await fetchDownload('/x', { fallbackFilename: 'f.csv' }, d)).toEqual({ ok: true, filename: 'f.csv' })
  })
  it('HTTP error with the server message → that message; nothing saved', async () => {
    const d = deps(new Response(JSON.stringify({ error: 'Forbidden — transactions permission required.' }), { status: 403 }))
    expect(await fetchDownload('/x', { fallbackFilename: 'f.csv' }, d)).toEqual({ ok: false, status: 403, error: 'Forbidden — transactions permission required.' })
    expect(d.saved).toEqual([])
  })
  it.each([[401, /session has expired/], [403, /permission/], [429, /Too many/], [500, /HTTP 500/]])('HTTP %s without a body → an actionable message', async (status, re) => {
    const out = await fetchDownload('/x', { fallbackFilename: 'f.csv' }, deps(new Response('oops', { status })))
    expect(out.ok).toBe(false)
    if (!out.ok) expect(out.error).toMatch(re)
  })
  it('a network failure is caught (no unhandled rejection) and reported', async () => {
    const out = await fetchDownload('/x', { fallbackFilename: 'f.csv' }, deps(new TypeError('Failed to fetch')))
    expect(out).toEqual({ ok: false, status: null, error: expect.stringMatching(/could not reach the server/) })
  })
  it('retry after a failure is just another call — each attempt saves at most once (no duplicate files)', async () => {
    const bad = deps(new Response('', { status: 500 }))
    expect((await fetchDownload('/x', { fallbackFilename: 'f.csv' }, bad)).ok).toBe(false)
    const good = deps(okRes())
    expect((await fetchDownload('/x', { fallbackFilename: 'f.csv' }, good)).ok).toBe(true)
    expect(good.saved.length).toBe(1)
    expect(bad.saved.length).toBe(0)
  })
  it('filename parsing', () => {
    expect(filenameFrom('attachment; filename="a b.csv"', 'x')).toBe('a b.csv')
    expect(filenameFrom("attachment; filename*=UTF-8''r%C3%A9sum%C3%A9.csv", 'x')).toBe('résumé.csv')
    expect(filenameFrom(null, 'x')).toBe('x')
  })
  it('downloadErrorMessage ignores a blank server error', async () => {
    expect(await downloadErrorMessage(new Response(JSON.stringify({ error: '  ' }), { status: 500 }))).toMatch(/HTTP 500/)
  })
  it('the four export buttons go through fetchDownload and show the error with Retry', () => {
    for (const f of ['app/(dashboard)/dashboard/finance/ledger/page.tsx', 'app/(dashboard)/dashboard/finance/settlements/page.tsx',
      'components/dashboard/finance/TransactionExplorer.tsx', 'app/(dashboard)/dashboard/campaigns/[slug]/page.tsx']) {
      const s = src(f)
      expect(s, f).toContain('fetchDownload(')
      expect(s, f).toContain('<ExportErrorNotice')
      expect(s, f).not.toMatch(/if \(!res\.ok\) return\b/)
    }
  })
})

// ── P3-4 / P3-5 ─────────────────────────────────────────────────────────────────────────────────────
describe('P3-4 / P3-5 · layouts that fit a phone', () => {
  it('the Finance header stacks on phones and its actions wrap', () => {
    const s = src('app/(dashboard)/dashboard/finance/page.tsx')
    expect(s).toContain('flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between sm:gap-4')
    expect(s).toContain('flex flex-wrap items-center gap-2 sm:max-w-[60%] sm:justify-end')
  })
  it('no admin table sits inside an overflow-hidden wrapper without horizontal scroll', () => {
    const walk = (d: string, out: string[] = []): string[] => {
      for (const n of readdirSync(d)) { const p = join(d, n); if (statSync(p).isDirectory()) walk(p, out); else if (/\.tsx$/.test(n)) out.push(p) }
      return out
    }
    const bad: string[] = []
    for (const f of [...walk(join(ROOT, 'app/(admin)')), ...walk(join(ROOT, 'components/admin'))]) {
      const L = readFileSync(f, 'utf8').split(/\r?\n/)
      L.forEach((line, i) => {
        if (!/<table\b/.test(line)) return
        const win = L.slice(Math.max(0, i - 6), i)
        if (win.some(l => /overflow-hidden/.test(l)) && !win.some(l => /overflow-(x-)?auto|overflow-x-scroll/.test(l))) bad.push(`${f.slice(ROOT.length + 1)}:${i + 1}`)
      })
    }
    expect(bad).toEqual([])
  })
})

// ── P3-6 / P3-7 / P3-8 ──────────────────────────────────────────────────────────────────────────────
describe('P3-6 · refund panels show a load ERROR, never "Loading…" forever or an empty list', () => {
  it.each(['components/admin/ExternalRefundsPanel.tsx', 'components/admin/RefundHoldsPanel.tsx', 'components/admin/RefundRequestsPanel.tsx'])('%s', f => {
    const s = src(f)
    expect(s).toMatch(/const \[loadError, setLoadError\] = useState<string \| null>\(null\)/)
    expect(s).toMatch(/catch \(e\) \{ if \(alive\) setLoadError\(/)
    expect(s).toMatch(/\{loadError \? \(/)
    expect(s).toContain('data-testid="panel-load-error"')
    expect(s).toMatch(/setLoadError\(null\); setReloadKey\(k => k \+ 1\)/)
    expect(s).not.toMatch(/setItems\(\[\]\); setMsg/)   // an error is never turned into an empty list
  })
})
describe('P3-6 · organizer settlement history: a failed load is an error, not an empty history', () => {
  it('initial load and refresh both set historyError; the table is replaced by an alert with Retry', () => {
    const s = src('app/(dashboard)/dashboard/finance/settlements/page.tsx')
    expect(s).toMatch(/setHistoryError\(setRes\.ok \? null : /)
    expect(s).toMatch(/if \(!res \|\| !res\.ok\) \{ setHistoryError\(/)
    expect(s).toContain('data-testid="settlement-history-error"')
  })
})
describe('P3-7 · the retrying failed-refund filter', () => {
  it('is a tab, typed, and styled', () => {
    const s = src('app/(admin)/admin/finance/PageClient.tsx')
    expect(s).toContain(`(['open', 'review', 'retrying', 'retried', 'resolved', 'ignored', 'all'] as const)`)
    expect(s).toMatch(/useState<'open' \| 'review' \| 'retrying' \| 'retried'/)
    expect(s).toMatch(/retrying: 'bg-amber-100/)
  })
  it('the API filters on any stored status (so the tab returns retrying records)', () => {
    expect(src('app/api/admin/failed-refunds/route.ts')).toMatch(/allDocs\.filter\(d => d\.status === statusFilter\)/)
  })
})
describe('P3-8 · Organizer 360: in transit is PART of available', () => {
  it('labels the arithmetic withdrawable = available − in payout requests − held back', () => {
    const s = src('app/(admin)/admin/organizers/[organizerUid]/PageClient.tsx')
    expect(s).toContain('label="↳ − in payout requests"')
    expect(s).toContain('label="= Withdrawable"')
    expect(s).toContain('label="↳ of which in payout requests"')
    expect(s).not.toMatch(/<Row label="In transit"/)
  })
  it('matches the server rule', () => {
    // UCR-1C — the rule moved to the client-safe module; the server module re-exports that SAME function
    expect(src('lib/settlements/payoutExposureRules.ts')).toMatch(/\(availablePaise \?\? 0\) - \(inTransitPaise \?\? 0\) - exposure\.totalPaise/)
    expect(src('lib/settlements/payoutExposure.ts')).toContain("export { withdrawableAfterExposure, type PayoutExposure } from './payoutExposureRules'")
  })
})

// ── P3-10 / P3-12 ───────────────────────────────────────────────────────────────────────────────────
describe('P3-10 · the rate limiter does not claim to be distributed', () => {
  it('the adapter and policies say per-instance', () => {
    expect(src('lib/rateLimit/redis.ts')).toMatch(/is NOT\s*(\/\/\s*)?distributed/)
    expect(src('lib/rateLimit/policies.ts')).not.toMatch(/keep using the distributed\s*\n?\s*\/\/ \(Redis\) limiter/)
    expect(src('lib/rateLimit.ts')).toMatch(/NOT distributed; every call counts per instance/)
  })
})
describe('P3-12 · no link to the non-existent /dashboard/attendees route', () => {
  it('nothing in app/ or components/ links there', () => {
    const walk = (d: string, out: string[] = []): string[] => {
      for (const n of readdirSync(d)) { const p = join(d, n); if (statSync(p).isDirectory()) walk(p, out); else if (/\.tsx?$/.test(n)) out.push(p) }
      return out
    }
    const hits = [...walk(join(ROOT, 'app')), ...walk(join(ROOT, 'components'))].filter(f => /['"`]\/dashboard\/attendees/.test(readFileSync(f, 'utf8')))
    expect(hits).toEqual([])
  })
})
