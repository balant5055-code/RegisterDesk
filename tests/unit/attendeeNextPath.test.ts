// M1-1 — the attendee portal's `?next=` rule (lib/attendee/nextPath). An open-redirect guard:
// every accepted value must be a same-origin path inside the attendee portal, and every
// attack shape must be refused (falling back to the portal home).

import { describe, it, expect } from 'vitest'
import {
  safeAttendeePath, safeAttendeeNext, attendeeNextFromSearch, attendeeLoginHref,
  ATTENDEE_HOME, ATTENDEE_LOGIN, ATTENDEE_NEXT_PARAM, MAX_NEXT_LENGTH,
} from '@/lib/attendee/nextPath'

describe('accepted: same-origin paths inside the attendee portal', () => {
  it.each([
    ['/attendee',                         '/attendee'],
    ['/attendee/',                        '/attendee/'],
    ['/attendee/tickets',                 '/attendee/tickets'],
    ['/attendee/registrations',           '/attendee/registrations'],
    ['/attendee/certificates?x=1',        '/attendee/certificates?x=1'],
    ['/attendee/tickets#latest',          '/attendee/tickets#latest'],
    ['  /attendee/donations  ',           '/attendee/donations'],          // trimmed
    ['/attendee/./tickets',               '/attendee/tickets'],            // resolved, still in scope
    ['/attendee/x/../tickets',            '/attendee/tickets'],            // resolved, still in scope
  ])('%s → %s', (raw, expected) => {
    expect(safeAttendeePath(raw)).toBe(expected)
    expect(safeAttendeeNext(raw)).toBe(expected)
  })
})

describe('rejected: every open-redirect and scope-escape shape → null / portal home', () => {
  it.each([
    // off-origin
    ['absolute https',                 'https://evil.example/attendee'],
    ['absolute http',                  'http://evil.example'],
    ['protocol-relative',              '//evil.example/attendee'],
    ['protocol-relative, 3 slashes',   '///evil.example'],
    ['backslash protocol-relative',    '/\\evil.example'],
    ['backslash later in the path',    '/attendee\\..\\admin'],
    ['javascript: scheme',             'javascript:alert(1)'],
    ['data: scheme',                   'data:text/html,<script>alert(1)</script>'],
    ['scheme with leading slash trick', '/https://evil.example'],
    // encoded separators
    ['encoded slash',                  '/attendee%2F..%2Fadmin'],
    ['encoded slash, lower case',      '/attendee%2f..%2fadmin'],
    ['encoded backslash',              '/%5Cevil.example'],
    ['double-encoded protocol-relative', '/%2F%2Fevil.example'],
    // in scope after parsing, but refused by the backslash / encoded-separator layer on its own
    ['encoded slashes inside the portal', '/attendee/%2F%2Fevil.example'],
    ['backslash inside the portal',       '/attendee/tickets\\evil'],
    // dot-segment escapes (resolved, then out of scope)
    ['dot-dot out of the portal',      '/attendee/../admin'],
    ['encoded dot-dot out',            '/attendee/%2e%2e/dashboard'],
    ['mixed-case encoded dot-dot',     '/attendee/%2E%2E/%2E%2E/admin'],
    // lookalike prefixes
    ['prefix lookalike',               '/attendeeX'],
    ['prefix lookalike with path',     '/attendees/tickets'],
    ['userinfo-looking prefix',        '/attendee@evil.example'],
    ['fullwidth slash lookalike',      '/attendee／tickets'],
    // other in-app destinations
    ['organizer dashboard',            '/dashboard'],
    ['admin console',                  '/admin'],
    ['api route',                      '/api/attendee/me'],
    ['root',                           '/'],
    ['relative, no leading slash',     'attendee/tickets'],
    // the login page itself (loop)
    ['login page',                     '/attendee/login'],
    ['login page with query',          '/attendee/login?next=/attendee'],
    ['login page with trailing slash', '/attendee/login/'],
    // control characters
    ['CRLF injection',                 '/attendee\r\nSet-Cookie: x=1'],
    ['NUL',                            '/attendee\u0000'],
    ['tab inside',                     '/atten\tdee'],
    // empty / absent / oversized
    ['empty',                          ''],
    ['whitespace',                     '   '],
    ['oversized',                      `/attendee/${'a'.repeat(MAX_NEXT_LENGTH)}`],
  ])('%s', (_label, raw) => {
    expect(safeAttendeePath(raw)).toBeNull()
    expect(safeAttendeeNext(raw)).toBe(ATTENDEE_HOME)
  })

  it('null, undefined and non-strings fall back to the portal home', () => {
    for (const v of [null, undefined, 42, {}, ['/attendee']] as unknown[]) {
      expect(safeAttendeePath(v as string)).toBeNull()
      expect(safeAttendeeNext(v as string)).toBe(ATTENDEE_HOME)
    }
  })

  it('every accepted result is a path on the portal, never an absolute or protocol-relative URL', () => {
    for (const raw of ['/attendee', '/attendee/tickets?x=1#y', '/attendee/./a/../b']) {
      const out = safeAttendeePath(raw)!
      expect(out.startsWith('/attendee')).toBe(true)
      expect(out.startsWith('//')).toBe(false)
      expect(new URL(out, 'https://registerdesk.test').origin).toBe('https://registerdesk.test')
    }
  })
})

describe('attendeeNextFromSearch — reading the login page query', () => {
  it('reads and validates ?next=', () => {
    expect(attendeeNextFromSearch('?next=%2Fattendee%2Ftickets')).toBe('/attendee/tickets')
    expect(attendeeNextFromSearch(new URLSearchParams({ next: '/attendee/certificates' }))).toBe('/attendee/certificates')
  })
  it('a missing or hostile ?next= falls back to the portal home', () => {
    expect(attendeeNextFromSearch('')).toBe(ATTENDEE_HOME)
    expect(attendeeNextFromSearch('?next=https%3A%2F%2Fevil.example')).toBe(ATTENDEE_HOME)
    expect(attendeeNextFromSearch('?next=%2F%2Fevil.example')).toBe(ATTENDEE_HOME)
    expect(attendeeNextFromSearch('?redirect=%2Fattendee%2Ftickets')).toBe(ATTENDEE_HOME)   // only `next` is read
  })
  it('the parameter name is `next`', () => {
    expect(ATTENDEE_NEXT_PARAM).toBe('next')
  })
})

describe('attendeeLoginHref — building the return link', () => {
  it('carries a valid portal destination, encoded as one value', () => {
    expect(attendeeLoginHref('/attendee/tickets')).toBe('/attendee/login?next=%2Fattendee%2Ftickets')
    expect(attendeeLoginHref('/attendee/certificates?x=1&y=2')).toBe('/attendee/login?next=%2Fattendee%2Fcertificates%3Fx%3D1%26y%3D2')
  })
  it('the home page, an invalid destination, or nothing → the bare login URL', () => {
    for (const v of ['/attendee', '/dashboard', '//evil.example', '/attendee/login', '', null, undefined]) {
      expect(attendeeLoginHref(v)).toBe(ATTENDEE_LOGIN)
    }
  })
  it('round-trips: what the link carries is exactly what the login page will honour', () => {
    for (const p of ['/attendee/tickets', '/attendee/donations?page=2', '/attendee/registrations#top']) {
      const href = attendeeLoginHref(p)
      expect(attendeeNextFromSearch(new URL(href, 'https://x.test').search)).toBe(p)
    }
  })
})
