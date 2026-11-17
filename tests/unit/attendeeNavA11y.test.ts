// M1-4 — attendee navigation accessibility.
//
// Real code, node environment (no DOM library): the drawer behaviour (lib/attendee/drawerA11y)
// runs against small fakes of document / dialog / button; the nav links and the drawer render
// to static markup; the shell's wiring is pinned by source.

import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createElement, Fragment } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

vi.mock('@/components/ui/Toast', () => ({ useToast: () => ({ showToast: () => {} }) }))

import { isNavActive, nextTrapIndex, attachDrawerBehavior, FOCUSABLE_SELECTOR, type KeyEventLike } from '@/lib/attendee/drawerA11y'
import { AttendeeNavLinks, AttendeeMobileDrawer } from '@/components/attendee/AttendeeShell'

// ─── Active route ────────────────────────────────────────────────────────────

describe('isNavActive — exact dashboard, segment-bounded sections', () => {
  it.each([
    ['/attendee',                     '/attendee',               true,  true],
    ['/attendee/',                    '/attendee',               true,  true],
    ['/attendee/tickets',             '/attendee',               true,  false],   // dashboard is exact
    ['/attendee/tickets',             '/attendee/tickets',       false, true],
    ['/attendee/tickets/',            '/attendee/tickets',       false, true],
    ['/attendee/tickets/abc',         '/attendee/tickets',       false, true],    // nested route → parent
    ['/attendee/certificates/x/y',    '/attendee/certificates',  false, true],
    ['/attendee/ticketsX',            '/attendee/tickets',       false, false],   // lookalike, not nested
    ['/attendee/tickets-archive',     '/attendee/tickets',       false, false],
    ['/attendee/registrations',       '/attendee/tickets',       false, false],
    ['',                              '/attendee/tickets',       false, false],
  ])('%s vs %s (exact=%s) → %s', (path, href, exact, expected) => {
    expect(isNavActive(path, href, exact)).toBe(expected)
  })
  it('null pathname → nothing active', () => expect(isNavActive(null, '/attendee', true)).toBe(false))
})

const links = (pathname: string | null) => renderToStaticMarkup(createElement(AttendeeNavLinks, { pathname }))
const currentLinks = (html: string) => [...html.matchAll(/<a [^>]*aria-current="page"[^>]*href="([^"]+)"|<a [^>]*href="([^"]+)"[^>]*aria-current="page"/g)].map(m => m[1] ?? m[2])

describe('aria-current on the nav links', () => {
  it.each([
    ['/attendee',                      '/attendee'],
    ['/attendee/registrations',        '/attendee/registrations'],
    ['/attendee/tickets',              '/attendee/tickets'],
    ['/attendee/tickets/reg-123',      '/attendee/tickets'],          // nested
    ['/attendee/donations',            '/attendee/donations'],
    ['/attendee/certificates',         '/attendee/certificates'],
  ])('%s → exactly one current link: %s', (pathname, expected) => {
    expect(currentLinks(links(pathname))).toEqual([expected])
  })

  it('an unknown or lookalike route marks nothing current', () => {
    expect(currentLinks(links('/attendee/ticketsX'))).toEqual([])
    expect(currentLinks(links('/attendee/login'))).toEqual([])
  })

  it('the active link keeps its existing appearance; others keep theirs', () => {
    const html = links('/attendee/tickets')
    expect(html).toMatch(/aria-current="page"[^>]*class="[^"]*bg-primary\/\[0\.08\] text-primary/)
    expect(html.match(/text-muted-foreground hover:bg-muted/g)).toHaveLength(4)
  })

  it('every link has a visible keyboard focus ring and a text name', () => {
    const html = links('/attendee')
    expect(html.match(/<a /g)).toHaveLength(5)
    expect(html.match(/focus-visible:ring-2/g)).toHaveLength(5)
    const names = [...html.matchAll(/<a [^>]*>([\s\S]*?)<\/a>/g)].map(m => m[1].replace(/<[^>]+>/g, '').trim())
    expect(names).toEqual(['Dashboard', 'Registrations', 'Tickets', 'Donations', 'Certificates'])   // icons are aria-hidden
  })
})

// ─── Drawer markup ───────────────────────────────────────────────────────────

const drawer = (pathname = '/attendee/donations') => renderToStaticMarkup(createElement(AttendeeMobileDrawer, {
  id: 'drawer-1', titleId: 'drawer-title-1', pathname, onClose: () => {}, onLogout: () => {},
}))

describe('mobile drawer markup', () => {
  it('is a modal dialog named by its visible title (aria-labelledby → "My Account")', () => {
    const html = drawer()
    expect(html).toMatch(/<div id="drawer-1"[^>]*role="dialog" aria-modal="true" aria-labelledby="drawer-title-1"/)
    expect(html).toContain('<span id="drawer-title-1" class="text-[13px] font-semibold text-foreground">My Account</span>')
  })

  it('controls have accessible names, are real buttons, and show focus', () => {
    const html = drawer()
    expect(html).toMatch(/<button type="button"[^>]*aria-label="Close menu"/)
    expect(html).toMatch(/<button type="button"[^>]*>.*Logout<\/button>/)
    expect(html.match(/<button /g)).toHaveLength(html.match(/<button type="button"/g)!.length)
    expect(html.match(/focus-visible:ring-2/g)!.length).toBe(7)       // close + 5 links + logout
  })

  it('the drawer nav marks the current page too', () => {
    expect(currentLinks(drawer('/attendee/donations'))).toEqual(['/attendee/donations'])
  })

  it('no duplicate ids when the desktop nav and the drawer are both rendered', () => {
    const html = renderToStaticMarkup(createElement(Fragment, null,
      createElement(AttendeeNavLinks, { pathname: '/attendee' }),
      createElement(AttendeeMobileDrawer, { id: 'd', titleId: 't', pathname: '/attendee', onClose: () => {}, onLogout: () => {} }),
    ))
    const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map(m => m[1])
    expect(new Set(ids).size).toBe(ids.length)
  })
})

// ─── Drawer behaviour (fakes) ────────────────────────────────────────────────

type Listener = (e: KeyEventLike) => void
function env(focusableCount = 3, overflow = '') {
  const listeners = new Set<Listener>()
  const doc = {
    activeElement: null as unknown,
    body: { style: { overflow } },
    addEventListener: (_t: 'keydown', fn: Listener) => { listeners.add(fn) },
    removeEventListener: (_t: 'keydown', fn: Listener) => { listeners.delete(fn) },
  }
  const mk = (name: string) => ({ name, isConnected: true, focus() { doc.activeElement = this } })
  const items = Array.from({ length: focusableCount }, (_, i) => mk(`item${i}`))
  const opener = mk('menu-button')
  const selectors: string[] = []
  const container = { querySelectorAll: (sel: string) => { selectors.push(sel); return items } }
  const onClose = vi.fn()
  const press = (key: string, shiftKey = false) => {
    const e = { key, shiftKey, preventDefault: vi.fn() }
    for (const l of [...listeners]) l(e)
    return e
  }
  return { doc, items, opener, container, onClose, press, listeners, selectors }
}

describe('attachDrawerBehavior', () => {
  it('on open: locks body scroll and moves focus to the first control (Close)', () => {
    const t = env()
    attachDrawerBehavior({ doc: t.doc, container: t.container, opener: t.opener, onClose: t.onClose })
    expect(t.doc.body.style.overflow).toBe('hidden')
    expect(t.doc.activeElement).toBe(t.items[0])
    expect(t.selectors[0]).toBe(FOCUSABLE_SELECTOR)
  })

  it('Escape closes the drawer', () => {
    const t = env()
    attachDrawerBehavior({ doc: t.doc, container: t.container, opener: t.opener, onClose: t.onClose })
    const e = t.press('Escape')
    expect(t.onClose).toHaveBeenCalledTimes(1)
    expect(e.preventDefault).toHaveBeenCalled()
  })

  it('Tab on the last control wraps to the first; Shift+Tab on the first wraps to the last', () => {
    const t = env(4)
    attachDrawerBehavior({ doc: t.doc, container: t.container, opener: t.opener, onClose: t.onClose })
    t.items[3].focus()
    const fwd = t.press('Tab')
    expect(t.doc.activeElement).toBe(t.items[0]); expect(fwd.preventDefault).toHaveBeenCalled()
    const back = t.press('Tab', true)
    expect(t.doc.activeElement).toBe(t.items[3]); expect(back.preventDefault).toHaveBeenCalled()
  })

  it('Tab between middle controls is left to the browser (no interference)', () => {
    const t = env(4)
    attachDrawerBehavior({ doc: t.doc, container: t.container, opener: t.opener, onClose: t.onClose })
    t.items[1].focus()
    expect(t.press('Tab').preventDefault).not.toHaveBeenCalled()
    expect(t.press('Tab', true).preventDefault).not.toHaveBeenCalled()
  })

  it('focus that escaped the drawer is pulled back in (Tab → first, Shift+Tab → last)', () => {
    const t = env(3)
    attachDrawerBehavior({ doc: t.doc, container: t.container, opener: t.opener, onClose: t.onClose })
    t.doc.activeElement = { name: 'outside' }
    t.press('Tab'); expect(t.doc.activeElement).toBe(t.items[0])
    t.doc.activeElement = { name: 'outside' }
    t.press('Tab', true); expect(t.doc.activeElement).toBe(t.items[2])
  })

  it('other keys are ignored', () => {
    const t = env()
    attachDrawerBehavior({ doc: t.doc, container: t.container, opener: t.opener, onClose: t.onClose })
    for (const k of ['Enter', 'ArrowDown', 'a']) expect(t.press(k).preventDefault).not.toHaveBeenCalled()
    expect(t.onClose).not.toHaveBeenCalled()
  })

  it('on close: listener removed, previous overflow restored, focus back on the menu button', () => {
    const t = env(3, 'scroll')
    const detach = attachDrawerBehavior({ doc: t.doc, container: t.container, opener: t.opener, onClose: t.onClose })
    expect(t.listeners.size).toBe(1)
    detach()
    expect(t.listeners.size).toBe(0)
    expect(t.doc.body.style.overflow).toBe('scroll')
    expect(t.doc.activeElement).toBe(t.opener)
    t.press('Escape')
    expect(t.onClose).not.toHaveBeenCalled()             // nothing listens any more
  })

  it('unmount with the drawer open: cleanup still unlocks scroll, but never focuses a removed button', () => {
    const t = env(3, '')
    const detach = attachDrawerBehavior({ doc: t.doc, container: t.container, opener: t.opener, onClose: t.onClose })
    t.opener.isConnected = false                          // the shell (and its button) left the page
    const focusSpy = vi.spyOn(t.opener, 'focus')
    detach()
    expect(t.doc.body.style.overflow).toBe('')
    expect(focusSpy).not.toHaveBeenCalled()
    expect(t.listeners.size).toBe(0)
  })

  it('no focusable controls: Tab is swallowed, nothing throws', () => {
    const t = env(0)
    attachDrawerBehavior({ doc: t.doc, container: t.container, opener: null, onClose: t.onClose })
    expect(t.press('Tab').preventDefault).toHaveBeenCalled()
  })

  it('nextTrapIndex covers every boundary', () => {
    expect(nextTrapIndex(0, -1, false)).toBeNull()
    expect(nextTrapIndex(3, -1, false)).toBe(0)
    expect(nextTrapIndex(3, -1, true)).toBe(2)
    expect(nextTrapIndex(3, 2, false)).toBe(0)
    expect(nextTrapIndex(3, 0, true)).toBe(2)
    expect(nextTrapIndex(3, 1, false)).toBeNull()
    expect(nextTrapIndex(1, 0, false)).toBe(0)
    expect(nextTrapIndex(1, 0, true)).toBe(0)
  })
})

// ─── Shell wiring (source) ───────────────────────────────────────────────────

describe('the shell wires it up', () => {
  const src = readFileSync(resolve(__dirname, '../../components/attendee/AttendeeShell.tsx'), 'utf8').replace(/\r\n/g, '\n')

  it('attaches the behaviour only while open, with the drawer and the menu button, and cleans up', () => {
    expect(src).toContain('if (!drawer || !drawerRef.current) return')
    expect(src).toContain('doc: document, container: drawerRef.current, opener: menuButtonRef.current, onClose: closeDrawer,')
    expect(src).toContain("return () => { desktop?.removeEventListener?.('change', onWiden); detach() }")
    expect(src).toContain('}, [drawer, closeDrawer])')
  })

  it('the menu button exposes its state and the drawer it controls', () => {
    expect(src).toContain('ref={menuButtonRef}')
    expect(src).toContain('aria-expanded={drawer}')
    expect(src).toContain('aria-controls={drawer ? drawerId : undefined}')
    expect(src).toContain('aria-haspopup="dialog"')
  })

  it('desktop navigation: same links, no drawer callback, unchanged sidebar container', () => {
    expect(src).toContain('<aside className="hidden w-56 shrink-0 md:block">')
    expect(src).toContain('<nav className="sticky top-[72px] flex flex-col gap-1" aria-label="Attendee navigation">')
    expect(src).toContain('<AttendeeNavLinks pathname={pathname} />')
    expect(src).not.toContain('pathname.startsWith(href)')            // the loose prefix match is gone
  })

  it('M1-3 behaviour is untouched (session check, retry, logout destination)', () => {
    expect(src).toContain('void checkAttendeeSession().then(check => {')
    expect(src).toContain('redirectToAttendeeLogin(href => router.replace(href), currentAttendeeLocation(), isCurrent)')
    expect(src).toContain('router.replace(ATTENDEE_LOGIN)')
  })
})
