// M2-9 — attendee portal accessibility polish, pinned at the unit level:
//   #1 a "Skip to main content" link: first in the shell, sr-only until focused, targeting the ONE <main> by a stable id
//   #2 a meaningful, static, privacy-safe browser title for every attendee route (segment layouts + one title map)
//   #3 the login page's <main> landmark
//   #4 the "Registration not found" state's <h1>
//   #5 unique, privacy-safe accessible names for each certificate's Verify / Download links
// The browser half (focus actually moving, axe-core, the accessibility tree) is verified with Playwright in M2-9.

import { describe, it, expect, vi } from 'vitest'

vi.mock('@/lib/firebase/admin', () => ({ adminAuth: {}, adminDb: {} }))

import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs'
import { resolve, join, relative } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { AttendeeSkipLink, ATTENDEE_MAIN_ID } from '@/components/attendee/AttendeeShell'
import { AttendeeLoginForm, type AttendeeLoginFormProps } from '@/components/attendee/AttendeeLoginForm'
import { EmptyState } from '@/components/attendee/ui'
import { ATTENDEE_PAGES, attendeePageMetadata, type AttendeePage } from '@/lib/attendee/pageTitles'
import { certificateActionLabels } from '@/lib/attendee/certificateActionLabels'

const ROOT = resolve(__dirname, '../..')
const src = (p: string) => readFileSync(resolve(ROOT, p), 'utf8')

// ─── #1 skip link ────────────────────────────────────────────────────────────

describe('M2-9 · #1 — skip to main content', () => {
  it('renders an in-page link to the main id, hidden until keyboard-focused, with a visible focus ring', () => {
    const html = renderToStaticMarkup(createElement(AttendeeSkipLink))
    expect(ATTENDEE_MAIN_ID).toBe('main-content')
    expect(html).toMatch(/^<a href="#main-content" class="[^"]*">Skip to main content<\/a>$/)
    const cls = html.match(/class="([^"]*)"/)![1].split(' ')
    expect(cls).toEqual(expect.arrayContaining(['sr-only', 'focus:not-sr-only', 'focus:fixed', 'focus:ring-2']))
    expect(cls.some(c => c.startsWith('focus:ring-primary'))).toBe(true)          // the portal's accent token, no new colour
  })

  it('is the FIRST element of the signed-in shell (before the menu button / header) and targets its ONE <main>', () => {
    const shell = src('components/attendee/AttendeeShell.tsx')
    const ret = shell.slice(shell.indexOf("const initial = (email[0] ?? 'A').toUpperCase()"))
    const firstTag = ret.slice(ret.indexOf('<div className="min-h-screen bg-background">') + 45).match(/<([A-Za-z]+)[\s/>]/)![1]
    expect(firstTag).toBe('AttendeeSkipLink')
    expect(ret.indexOf('<AttendeeSkipLink />')).toBeLessThan(ret.indexOf('<header'))
    const code = shell.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')   // JSX only — comments mention <main>
    expect((code.match(/<main\b/g) ?? []).length).toBe(1)
    expect(code).toMatch(/<main id=\{ATTENDEE_MAIN_ID\} tabIndex=\{-1\} className="[^"]*focus:outline-none[^"]*"/)
    expect((code.match(/<AttendeeSkipLink \/>/g) ?? []).length).toBe(1)         // one skip link, never doubled
  })

  it('the attendee routes never render another shell (which would bring a second main-content / skip link)', () => {
    for (const f of walk(resolve(ROOT, 'app/attendee')).filter(p => p.endsWith('.tsx'))) {
      const s = readFileSync(f, 'utf8')
      expect(s, relative(ROOT, f)).not.toMatch(/HomeShell|EventPageShell|EventUtilityLayout|SkipToContent|id="main-content"/)
    }
  })
})

// ─── #2 titles ───────────────────────────────────────────────────────────────

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap(n => { const p = join(dir, n); return statSync(p).isDirectory() ? walk(p) : [p] })
}
const SEGMENT_PAGE: Record<string, AttendeePage> = {
  'app/attendee':                    'dashboard',
  'app/attendee/registrations':      'registrations',
  'app/attendee/registrations/[id]': 'registration',
  'app/attendee/tickets':            'tickets',
  'app/attendee/donations':          'donations',
  'app/attendee/certificates':       'certificates',
  'app/attendee/login':              'login',
  'app/attendee/signup':             'signup',   // Attendee Auth Batch B — explicit account creation
  'app/attendee/forgot':             'forgot',   // Attendee Auth Batch C — request a password-reset link
  'app/attendee/reset':              'reset',    // Attendee Auth Batch C — choose a new password
}

describe('M2-9 · #2 — meaningful page titles', () => {
  it('every attendee route segment with a page has its OWN layout exporting its OWN title (none falls back)', () => {
    const pages = walk(resolve(ROOT, 'app/attendee')).filter(p => /[\\/]page\.tsx$/.test(p)).map(p => relative(ROOT, p).replace(/\\/g, '/').replace(/\/page\.tsx$/, ''))
    expect(pages.sort()).toEqual(Object.keys(SEGMENT_PAGE).sort())                  // a new page must be added here deliberately
    for (const [seg, key] of Object.entries(SEGMENT_PAGE)) {
      const layout = `${seg}/layout.tsx`
      expect(existsSync(resolve(ROOT, layout)), layout).toBe(true)
      expect(src(layout), layout).toContain(`export const metadata: Metadata = attendeePageMetadata('${key}')`)
    }
  })

  it('the segment layouts only add metadata — they render their children unchanged', () => {
    for (const seg of Object.keys(SEGMENT_PAGE).filter(s => s !== 'app/attendee')) {
      expect(src(`${seg}/layout.tsx`), seg).toMatch(/export default function Layout\(\{ children \}: \{ children: React\.ReactNode \}\) \{\s+return children\s+\}/)
    }
  })

  it('titles are distinct, meaningful, static and generic; the old shared title is gone', () => {
    const titles = Object.values(ATTENDEE_PAGES).map(p => p.title)
    expect(new Set(titles).size).toBe(titles.length)
    expect(titles).not.toContain('My Account | RegisterDesk')
    expect(ATTENDEE_PAGES).toMatchObject({
      dashboard: { title: 'Attendee Dashboard | RegisterDesk' }, registrations: { title: 'My Registrations | RegisterDesk' },
      registration: { title: 'Registration Details | RegisterDesk' }, tickets: { title: 'My Tickets | RegisterDesk' },
      donations: { title: 'My Donations | RegisterDesk' }, certificates: { title: 'My Certificates | RegisterDesk' },
      login: { title: 'Attendee Login | RegisterDesk' },
    })
    for (const t of titles) expect(t).toMatch(/^[A-Za-z ]+ \| RegisterDesk$/)        // no ids, names, emails or placeholders
  })

  it('every page stays noIndex; the detail page canonical never carries a registration id', () => {
    for (const key of Object.keys(ATTENDEE_PAGES) as AttendeePage[]) {
      const m = attendeePageMetadata(key)
      expect(m.title, key).toBe(ATTENDEE_PAGES[key].title)
      expect(m.robots, key).toEqual({ index: false, follow: false })
      expect(String(m.alternates?.canonical), key).toMatch(/\/attendee(\/[a-z]+)?$/)
    }
    expect(String(attendeePageMetadata('registration').alternates?.canonical)).toMatch(/\/attendee\/registrations$/)
  })
})

// ─── #3 login <main> ─────────────────────────────────────────────────────────

const loginHtml = (over: Partial<AttendeeLoginFormProps> = {}) => {
  const noop = () => {}
  return renderToStaticMarkup(createElement(AttendeeLoginForm, {
    step: 'email', email: 'a@example.test', code: '', codeLength: 6, busy: false, error: null, notice: null, resendIn: 0,
    policyState: 'ready', onRetryPolicy: noop, onEmailChange: noop, onCodeChange: noop, onRequest: noop, onVerify: noop, onResend: noop, onChangeEmail: noop,
    ...over,
  } as AttendeeLoginFormProps))
}

describe('M2-9 · #3 — login <main> landmark', () => {
  it('exactly one <main>, wrapping the whole sign-in card, in every state (email, code, error, settings failure)', () => {
    for (const over of [{}, { step: 'otp' as const }, { error: 'Enter a valid email address.' }, { policyState: 'error' as const }, { step: 'otp' as const, policyState: 'loading' as const }]) {
      const html = loginHtml(over)
      expect((html.match(/<main\b/g) ?? []).length, JSON.stringify(over)).toBe(1)
      expect(html, JSON.stringify(over)).toMatch(/^<main class="flex min-h-\[100dvh\] items-center justify-center bg-background px-4 py-8">[\s\S]*<\/main>$/)
      expect(html).toContain('<h1 class="text-[19px] font-bold tracking-tight text-foreground">Attendee sign in</h1>')
    }
  })
  it('the login route renders without the portal shell (so the form\'s <main> is the only one)', () => {
    expect(src('components/attendee/AttendeeLayoutShell.tsx')).toContain("{isLogin ? children : <AttendeeShell>{children}</AttendeeShell>}")
  })
})

// ─── #4 not-found <h1> ───────────────────────────────────────────────────────

describe('M2-9 · #4 — "Registration not found" heading', () => {
  it('EmptyState renders its title as <h1> only when asked; lists keep <p> (same text, same styling)', () => {
    const h1 = renderToStaticMarkup(createElement(EmptyState, { titleAs: 'h1', title: 'Registration not found', hint: 'x' }))
    const p = renderToStaticMarkup(createElement(EmptyState, { title: 'No tickets yet' }))
    expect(h1).toContain('<h1 class="text-[14px] font-medium text-foreground">Registration not found</h1>')
    expect(p).toContain('<p class="text-[14px] font-medium text-foreground">No tickets yet</p>')
    expect(p).not.toContain('<h1')
  })
  it('the detail page\'s not-found branch uses the <h1>, with the same generic wording for every unavailable id', () => {
    const page = src('app/attendee/registrations/[id]/page.tsx')
    expect(page).toMatch(/view\.kind === 'not_found' && \([\s\S]*<EmptyState titleAs="h1" title="Registration not found" hint="It may have been removed, or it isn’t linked to the email you signed in with\." \/>/)
    expect((page.match(/titleAs="h1"/g) ?? []).length).toBe(1)
  })
})

// ─── #5 certificate link names ───────────────────────────────────────────────

describe('M2-9 · #5 — unique certificate action names', () => {
  it('each link is named for its own certificate, starts with the visible word, and says it opens a new tab', () => {
    const [a, b] = certificateActionLabels([{ eventName: 'City Run 10K', issuedLabel: '1 Nov 2026' }, { eventName: 'Monsoon Half Marathon', issuedLabel: '12 Aug 2025' }])
    expect(a).toEqual({ download: 'Download certificate for City Run 10K, issued 1 Nov 2026 (opens in a new tab)', verify: 'Verify certificate for City Run 10K, issued 1 Nov 2026 (opens in a new tab)' })
    expect(b.download).toBe('Download certificate for Monsoon Half Marathon, issued 12 Aug 2025 (opens in a new tab)')
  })

  it('same event AND same issue date → an ordinal keeps every name unique; same event on other dates needs none', () => {
    const l = certificateActionLabels([
      { eventName: 'City Run 10K', issuedLabel: '1 Nov 2026' }, { eventName: 'City Run 10K', issuedLabel: '1 Nov 2026' },
      { eventName: 'city run 10k ', issuedLabel: '1 Nov 2026' }, { eventName: 'City Run 10K', issuedLabel: '2 Nov 2026' },
    ])
    expect(l.map(x => x.download)).toEqual([
      'Download certificate 1 of 3 for City Run 10K, issued 1 Nov 2026 (opens in a new tab)',
      'Download certificate 2 of 3 for City Run 10K, issued 1 Nov 2026 (opens in a new tab)',
      'Download certificate 3 of 3 for city run 10k, issued 1 Nov 2026 (opens in a new tab)',
      'Download certificate for City Run 10K, issued 2 Nov 2026 (opens in a new tab)',
    ])
    const all = l.flatMap(x => [x.download, x.verify])
    expect(new Set(all).size).toBe(all.length)
  })

  it('missing / blank event name or date degrade to safe generic text; nothing but the two visible fields is used', () => {
    const [x, y] = certificateActionLabels([{ eventName: null, issuedLabel: '' }, { eventName: '  ', issuedLabel: undefined }])
    expect(x.download).toBe('Download certificate 1 of 2 for your event (opens in a new tab)')
    expect(y.verify).toBe('Verify certificate 2 of 2 for your event (opens in a new tab)')
    expect(certificateActionLabels([])).toEqual([])
    // the helper's input type has no id / token / url / attendee field to leak
    const input = { eventName: 'E', issuedLabel: 'D', certificateId: 'RDC-2026-ABC123', verificationToken: 'secret-token', attendeeEmail: 'a@b.test' }
    const out = JSON.stringify(certificateActionLabels([input]))
    for (const s of ['RDC-2026-ABC123', 'secret-token', 'a@b.test']) expect(out).not.toContain(s)
  })

  it('the certificates page wires the names onto BOTH links, keeping the visible text and the URLs', () => {
    const page = src('app/attendee/certificates/page.tsx')
    expect(page).toContain("certificateActionLabels((items ?? []).map(c => ({ eventName: c.eventName, issuedLabel: fmtDate(c.issuedAt) })))")
    expect(page).toMatch(/<a href=\{c\.verificationUrl\} target="_blank" rel="noopener noreferrer" aria-label=\{labels\[i\]\?\.verify\}/)
    expect(page).toMatch(/<a href=\{c\.downloadUrl\} target="_blank" rel="noopener noreferrer" aria-label=\{labels\[i\]\?\.download\}/)
    expect(page).toMatch(/<ShieldCheck className="size-4" aria-hidden \/> Verify\s/)
    expect(page).toMatch(/<Download className="size-4" aria-hidden \/> Download\s/)
  })
})
