// RD-SEO-07 (2026-11-16) — Firebase SDK and AuthProvider isolation.
//
// The ONE client auth provider (components/auth/AuthProvider) used to wrap the whole app from the root
// layout, so every public page — homepage, pricing, commercial pages, causes, event pages — downloaded
// and initialised Firebase Auth + Firestore although none of them reads a session. It is now mounted by
// each surface that does, and the event/campaign Report button loads Firebase only when a report is sent.
//
// These checks walk the real import graph of every app/**/page.tsx (static imports, `@/` alias and
// relative paths, the 'use client' boundary) so the guarantee holds for pages added later:
//   1. no page can call useAuth() outside a provider (it would throw at runtime);
//   2. the public pages statically reach no Firebase client SDK;
//   3. the provider is mounted exactly where intended — one provider, no second auth source;
//   4. guest registration keeps an OPTIONAL session (provider around the form only);
//   5. the Report button attaches an organizer token only, loaded on demand.

import { describe, it, expect } from 'vitest'
import { readFileSync, existsSync, statSync, readdirSync } from 'node:fs'
import { join, dirname, resolve, relative } from 'node:path'

const ROOT = process.cwd()
const read = (p: string) => readFileSync(p, 'utf8')
const code = (s: string) => s.replace(/\{\/\*[\s\S]*?\*\/\}/g, '').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
const rel = (f: string) => relative(ROOT, f).replace(/\\/g, '/')

// ─── import graph ──────────────────────────────────────────────────────────────────────────────────────────────────

type Info = { client: boolean; usesAuth: boolean; mounts: boolean; specs: string[] }
const infoCache = new Map<string, Info>()
const EXT = ['.tsx', '.ts', '.jsx', '.js', '/index.tsx', '/index.ts', '/index.js']

function resolveSpec(from: string, spec: string): string | { pkg: string } | null {
  let base: string
  if (spec.startsWith('@/')) base = join(ROOT, spec.slice(2))
  else if (spec.startsWith('.')) base = resolve(dirname(from), spec)
  else return { pkg: spec }
  if (existsSync(base) && statSync(base).isFile()) return base
  for (const e of EXT) if (existsSync(base + e)) return base + e
  return null
}

function info(file: string): Info {
  const hit = infoCache.get(file)
  if (hit) return hit
  const raw = read(file)
  const src = code(raw)
  const specs: string[] = []
  // Static imports and re-exports only (a dynamic import() is deliberately NOT followed: it is a separate,
  // on-demand chunk). Type-only imports are erased by the compiler and are skipped.
  const re = /(?:^|\n)\s*(?:import|export)\s+(type\s+)?(?:[\s\S]*?)\s*from\s*['"]([^'"]+)['"]|(?:^|\n)\s*import\s*['"]([^'"]+)['"]/g
  let m: RegExpExecArray | null
  while ((m = re.exec(src))) { if (m[1]) continue; specs.push(m[2] ?? m[3]) }
  const i: Info = {
    client: /^\s*['"]use client['"]/.test(src),
    usesAuth: /\buseAuth\s*\(/.test(src) && !/export function useAuth\b/.test(src),
    mounts: /<AuthProvider[\s>]/.test(src) && !/export function AuthProvider\b/.test(src),
    specs,
  }
  infoCache.set(file, i)
  return i
}

/** The static import closure of `entry`: files that call useAuth(), and Firebase SDK imports made from CLIENT code. */
function closure(entry: string) {
  const seen = new Set<string>()
  const useAuth = new Set<string>()
  const firebaseClient = new Set<string>()
  const stack: Array<[string, boolean]> = [[entry, false]]
  while (stack.length) {
    const [f, parentClient] = stack.pop()!
    const key = f + '|' + parentClient
    if (seen.has(key)) continue
    seen.add(key)
    const i = info(f)
    const client = parentClient || i.client
    if (i.usesAuth) useAuth.add(rel(f))
    for (const s of i.specs) {
      const r = resolveSpec(f, s)
      if (!r) continue
      if (typeof r !== 'string') { if (client && /^firebase\/(app|auth|firestore|storage)$/.test(r.pkg)) firebaseClient.add(`${rel(f)} -> ${r.pkg}`); continue }
      if (/node_modules/.test(r)) continue
      stack.push([r, client])
    }
  }
  return { useAuth, firebaseClient }
}

function pages(dir = join(ROOT, 'app'), acc: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) { if (e.name !== 'api') pages(p, acc) }
    else if (/^page\.(tsx|ts|jsx)$/.test(e.name)) acc.push(p)
  }
  return acc
}

function layoutChain(page: string): string[] {
  const chain: string[] = []
  const appDir = resolve(ROOT, 'app')
  let d = dirname(page)
  for (;;) {
    for (const n of ['layout.tsx', 'layout.ts']) if (existsSync(join(d, n))) chain.unshift(join(d, n))
    if (resolve(d) === appDir) break
    d = dirname(d)
  }
  return chain
}

const routeOf = (page: string) => rel(page).replace(/^app/, '').replace(/\/page\.(tsx|ts|jsx)$/, '').replace(/\/\([^)]+\)/g, '') || '/'

type Row = { route: string; file: string; provider: string[]; useAuth: string[]; firebaseClient: string[] }
const ROWS: Row[] = pages().map(p => {
  const files = [...layoutChain(p), p]
  const useAuth = new Set<string>(), fb = new Set<string>()
  for (const f of files) { const c = closure(f); c.useAuth.forEach(x => useAuth.add(x)); c.firebaseClient.forEach(x => fb.add(x)) }
  return { route: routeOf(p), file: rel(p), provider: files.filter(f => info(f).mounts).map(rel), useAuth: [...useAuth], firebaseClient: [...fb] }
})
const row = (route: string) => {
  const r = ROWS.find(x => x.route === route)
  if (!r) throw new Error('no page for ' + route)
  return r
}

// ═══ 1. useAuth() is always inside a provider ═══════════════════════════════════════════════════════════════════════

describe('SEO-07 · 1. every page that reads the session is inside an AuthProvider', () => {
  it('the walker sees the whole app (sanity: many pages, and the session readers among them)', () => {
    expect(ROWS.length).toBeGreaterThan(150)
    expect(ROWS.filter(r => r.useAuth.length).length).toBeGreaterThan(100)
  })

  it('no page reaches useAuth() without a provider in its layout chain or on the page itself', () => {
    const offenders = ROWS.filter(r => r.useAuth.length && !r.provider.length).map(r => `${r.route} <- ${r.useAuth.join(', ')}`)
    expect(offenders).toEqual([])
  })

  it('the root layout does not mount (or import) the provider', () => {
    const src = code(read('app/layout.tsx'))
    expect(src).not.toMatch(/AuthProvider/)
  })
})

// ═══ 2. public pages load no Firebase client ═══════════════════════════════════════════════════════════════════════

describe('SEO-07 · 2. public pages statically load no Firebase client SDK', () => {
  const PUBLIC = [
    '/', '/about', '/contact', '/support', '/security', '/pricing', '/privacy', '/terms', '/refund-policy', '/cookie-policy',
    '/event-registration-platform', '/event-ticketing-platform', '/event-management-software', '/event-booking-platform',
    '/marathon-registration', '/qr-code-event-check-in',
    '/solutions/conferences', '/solutions/corporate', '/solutions/fundraisers', '/solutions/schools', '/solutions/sports',
    '/causes', '/campaign/[slug]',
    '/events', '/events/[slug]', '/events/[slug]/gallery', '/events/[slug]/gallery/[gallerySlug]', '/events/[slug]/photos',
    '/events/[slug]/speak', '/events/[slug]/sponsor', '/events/[slug]/register/success',
    '/results', '/results/[eventSlug]',
  ]
  for (const route of PUBLIC) {
    it(route, () => {
      const r = row(route)
      expect(r.provider, route + ' mounts the provider').toEqual([])
      expect(r.firebaseClient, route + ' imports the Firebase client').toEqual([])
    })
  }

  it('attendee pages mount no organizer provider (they use the separate rd-attendee app only)', () => {
    const attendee = ROWS.filter(r => r.route === '/attendee' || r.route.startsWith('/attendee/'))
    expect(attendee.length).toBeGreaterThan(5)
    for (const r of attendee) {
      expect(r.provider, r.route).toEqual([])
      expect(r.useAuth, r.route).toEqual([])
      // Any Firebase client there is the attendee app's — never the default app's auth module.
      for (const f of r.firebaseClient) expect(f, r.route).not.toMatch(/^lib\/firebase\/auth\//)
    }
  })
})

// ═══ 3. one provider, mounted exactly where intended ═══════════════════════════════════════════════════════════════

describe('SEO-07 · 3. the single provider is mounted per surface', () => {
  const MOUNTS = [
    'app/(admin)/layout.tsx',
    'app/(admin-auth)/layout.tsx',
    'app/(admin-preview)/layout.tsx',
    'app/(auth)/layout.tsx',
    'app/(dashboard)/layout.tsx',
    'app/events/[slug]/register/page.tsx',
    'app/events/[slug]/staff-login/page.tsx',
    'app/ops/layout.tsx',
    'app/staff/layout.tsx',
  ]

  it('mounted by exactly these files, each importing THE provider module', () => {
    const walk = (d: string, acc: string[] = []) => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        const p = join(d, e.name)
        if (e.isDirectory()) { if (!['node_modules', '.git'].includes(e.name) && !e.name.startsWith('.next')) walk(p, acc) }
        else if (/\.(tsx|jsx)$/.test(e.name)) acc.push(p)
      }
      return acc
    }
    const found = ['app', 'components', 'features', 'lib'].flatMap(d => walk(join(ROOT, d))).filter(f => info(f).mounts).map(rel).sort()
    expect(found).toEqual([...MOUNTS].sort())
    for (const f of MOUNTS) expect(read(f), f).toMatch(/import \{[^}]*\bAuthProvider\b[^}]*\} *from '@\/components\/auth\/AuthProvider'/)
  })

  it('every sign-in page and every sign-out destination is inside the provider (the cache reconcile + attendee screen run there)', () => {
    for (const route of ['/login', '/forgot-password', '/verify-email', '/verify-email-success', '/welcome', '/admin/login', '/staff/login', '/events/[slug]/staff-login']) {
      expect(row(route).provider.length, route).toBeGreaterThan(0)
    }
  })

  it('the dashboard and admin shells are wrapped by their own layout, which reads the session INSIDE it', () => {
    for (const [f, shell] of [['app/(dashboard)/layout.tsx', 'DashboardShell'], ['app/(admin)/layout.tsx', 'AdminShell']] as const) {
      const src = code(read(f))
      expect(src, f).toMatch(new RegExp(`export default function \\w+\\([^)]*\\)[^{]*\\{\\s*return <AuthProvider><${shell}>\\{children\\}</${shell}></AuthProvider>`))
      expect(src, f).toMatch(new RegExp(`function ${shell}\\(`))
    }
  })

  it('the provider itself is unchanged in behaviour: one listener pair, screening, first-load reconcile', () => {
    const p = code(read('components/auth/AuthProvider.tsx'))
    expect(p.match(/onAuthStateChanged\(auth,/g)?.length).toBe(1)
    expect(p.match(/onIdTokenChanged\(auth,/g)?.length).toBe(1)
    expect(p).toMatch(/screenDefaultAppUser\(raw\)/)
    expect(p).toMatch(/reconcileDeviceAccount\(uid\)/)
    expect(p).toMatch(/throw new Error\('useAuth\(\) must be used within <AuthProvider>'\)/)
  })
})

// ═══ 4. guest registration ═════════════════════════════════════════════════════════════════════════════════════════

describe('SEO-07 · 4. registration keeps an OPTIONAL session', () => {
  const src = code(read('app/events/[slug]/register/page.tsx'))

  it('the provider wraps the registration form, and only the form', () => {
    expect(src.match(/<AuthProvider>/g)?.length).toBe(1)
    expect(src).toMatch(/<AuthProvider>\s*<RegisterClient\b[\s\S]*?\/>\s*<\/AuthProvider>/)
  })

  it('a guest is never asked to sign in: the token is read only when a user exists, and is optional on the request', () => {
    const c = code(read('app/events/[slug]/register/RegisterClient.tsx'))
    expect(c).toMatch(/const t = authUser \? await getToken\(\) : null/)
    expect(c).toMatch(/if \(authToken\) headers\['Authorization'\] = `Bearer \$\{authToken\}`/)
  })
})

// ═══ 5. Report button ══════════════════════════════════════════════════════════════════════════════════════════════

describe('SEO-07 · 5. the Report button loads Firebase on demand', () => {
  const src = code(read('components/report/ReportButton.tsx'))

  it('has no static import of the Firebase auth module', () => {
    expect(src).not.toMatch(/^\s*import\s[^\n]*['"]@\/lib\/firebase\/auth['"]/m)
    expect(src).not.toMatch(/^\s*import\s[^\n]*['"]firebase\//m)
  })

  it('imports it only when a report is sent, waits for the persisted session, and never attaches an attendee token', () => {
    expect(src).toMatch(/import\('@\/lib\/firebase\/auth'\)/)
    expect(src).toMatch(/await auth\.authStateReady\(\)/)
    expect(src).toMatch(/isAttendeePrincipalUser\(user\)\) return null/)
    expect(src).toMatch(/const token = await optionalOrganizerToken\(\)/)
  })
})

// ═══ 6. no prefetch of the signed-in app from public pages ═════════════════════════════════════════════════════════
// Static app routes (/login, /dashboard/events/new/visibility) are prefetched IN FULL when a link to them scrolls into
// view — their client bundle is the organizer session, which the public page would then download and start. Measured
// on /about and the commercial pages before this rule: Firebase Auth's IndexedDB was created on page load.

describe('SEO-07 · 6. public links into the signed-in app are not prefetched', () => {
  it('appEntryPrefetch: false for app entry routes, default for everything else', async () => {
    const { appEntryPrefetch, CTAS } = await import('@/lib/marketing/cta')
    for (const h of ['/login', '/login?next=%2Fdashboard', '/dashboard', '/dashboard/events/new/visibility', '/admin/login', '/staff/login', '/ops', '/forgot-password', '/welcome', '/attendee/login', '/attendee/login?next=%2Fattendee%2Ftickets', '/attendee/reset']) {
      expect(appEntryPrefetch(h), h).toBe(false)
    }
    for (const h of ['/', '/pricing', '/contact', '/events', '/events/x/register', '/causes', '/loginx', '/dashboards', '/administration', '/attendee/tickets', '/attendee/registrations', '/results']) {
      expect(appEntryPrefetch(h), h).toBeUndefined()
    }
    expect(appEntryPrefetch(CTAS.startFree.href)).toBe(false)
    expect(appEntryPrefetch(CTAS.login.href)).toBe(false)
    expect(appEntryPrefetch(CTAS.bookDemo.href)).toBeUndefined()
  })

  it('every marketing link that renders a CTA href passes it through appEntryPrefetch', () => {
    const cases: Array<[string, string[]]> = [
      ['components/marketing/platform/PlatformHero.tsx', ['primary.href', 'secondary.href']],
      ['components/marketing/platform/PlatformCTA.tsx', ['primary.href', 'secondary.href']],
      ['components/marketing/sections/FinalCTA.tsx', ['primary.href', 'secondary.href']],
      ['app/pricing/page.tsx', ['startFree.href']],
      ['components/marketing/pricing/PricingCalculator.tsx', ['ctaHref']],
      ['app/pricing/page.tsx', ['cta.href']],
      ['app/support/page.tsx', ['l.href']],
    ]
    // The navbar's organizer door (→ getCta('login').href). Only that component: the navbar's other links are public.
    const nav = code(read('components/discovery/home/HomeNavbar.tsx'))
    const door = nav.slice(nav.indexOf('function OrganizerButton('), nav.indexOf('function OrganizerButton(') + 600)
    expect(door).toContain('prefetch={appEntryPrefetch(href)}')
    expect(nav).toMatch(/const organizersHref = getCta\('login'\)\.href/)
    for (const [f, hrefs] of cases) {
      const src = code(read(f))
      for (const h of hrefs) {
        // Every <Link …> opening tag (up to the first '>') whose href is exactly {h}. Plain string scanning, no regex.
        const links = src.split('<Link').slice(1).map(t => t.slice(0, t.indexOf('>') + 1)).filter(t => t.includes(`href={${h}}`))
        expect(links.length, `${f}: <Link href={${h}}>`).toBeGreaterThan(0)
        for (const l of links) expect(l, f).toContain(`prefetch={appEntryPrefetch(${h})}`)
      }
    }
  })
})
