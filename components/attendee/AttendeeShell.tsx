'use client'

import { useCallback, useEffect, useId, useRef, useState } from 'react'
import Link                    from 'next/link'
import { usePathname, useRouter } from 'next/navigation'
import { cn }                  from '@/lib/utils/cn'
import { useToast }            from '@/components/ui/Toast'
import {
  checkAttendeeSession, redirectToAttendeeLogin, resetAttendeeLoginRedirect, currentAttendeeLocation,
} from '@/lib/attendee/sessionExpiry'
import { ATTENDEE_LOGIN }      from '@/lib/attendee/nextPath'
import { attachDrawerBehavior, isNavActive } from '@/lib/attendee/drawerA11y'
import {
  LayoutDashboard, ClipboardList, Ticket, Heart, Award, LogOut, Menu, X, ShieldCheck, AlertCircle,
} from 'lucide-react'

const NAV = [
  { href: '/attendee',               label: 'Dashboard',     icon: LayoutDashboard, exact: true },
  { href: '/attendee/registrations', label: 'Registrations', icon: ClipboardList },
  { href: '/attendee/tickets',       label: 'Tickets',       icon: Ticket },
  { href: '/attendee/donations',     label: 'Donations',     icon: Heart },
  { href: '/attendee/certificates',  label: 'Certificates',  icon: Award },
] as const

type State = 'loading' | 'authed' | 'redirecting' | 'error'

/** M1-4: a visible keyboard focus indicator, shared by every shell control. */
const FOCUS_RING = 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40'

export default function AttendeeShell({ children }: { children: React.ReactNode }) {
  const router   = useRouter()
  const pathname = usePathname()
  const { showToast } = useToast()
  const [state, setState] = useState<State>('loading')
  const [email, setEmail] = useState('')
  const [drawer, setDrawer] = useState(false)

  // M1-4 — mobile drawer accessibility (lib/attendee/drawerA11y): while open, body scroll is
  // locked, focus moves into the drawer, Escape closes it and Tab / Shift+Tab stay inside;
  // on close focus returns to the menu button. The effect's cleanup undoes all of it — also
  // when the shell unmounts with the drawer open. Widening to the desktop layout (where the
  // drawer is hidden) closes it, so no invisible trap or scroll lock can remain.
  const menuButtonRef = useRef<HTMLButtonElement>(null)
  const drawerRef     = useRef<HTMLDivElement>(null)
  const drawerId      = useId()
  const drawerTitleId = useId()
  const closeDrawer   = useCallback(() => setDrawer(false), [])

  useEffect(() => {
    if (!drawer || !drawerRef.current) return
    const detach = attachDrawerBehavior({
      doc: document, container: drawerRef.current, opener: menuButtonRef.current, onClose: closeDrawer,
    })
    const desktop = typeof window.matchMedia === 'function' ? window.matchMedia('(min-width: 768px)') : null
    const onWiden = (e: MediaQueryListEvent) => { if (e.matches) closeDrawer() }
    desktop?.addEventListener?.('change', onWiden)
    return () => { desktop?.removeEventListener?.('change', onWiden); detach() }
  }, [drawer, closeDrawer])

  // Server-validated session — never trust client state.
  //
  // M1-3: no / expired session → /attendee/login?next=<this page> (path + query, validated by
  // attendeeLoginHref), via the shared once-only redirect so the lists' and dashboard's 401s
  // cannot add a second navigation. A NETWORK or server failure is not "signed out": it shows
  // a Retry screen instead of bouncing the attendee to login. A check that resolves after the
  // shell unmounted, or after a newer check started, does nothing.
  const mounted = useRef(false)
  const checkId = useRef(0)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  const checkSession = useCallback(() => {
    const id = ++checkId.current
    const isCurrent = () => mounted.current && id === checkId.current
    setState('loading')
    void checkAttendeeSession().then(check => {
      if (!isCurrent()) return
      if (check.result === 'unauthenticated') {
        setState('redirecting')
        redirectToAttendeeLogin(href => router.replace(href), currentAttendeeLocation(), isCurrent)
        return
      }
      if (check.result === 'error') { setState('error'); return }
      // Authenticated: a later expiry may redirect again.
      resetAttendeeLoginRedirect()
      setEmail(check.email)
      setState('authed')
    })
  }, [router])

  useEffect(() => {
    const t = setTimeout(checkSession, 0)
    return () => clearTimeout(t)
  }, [checkSession])

  async function handleLogout() {
    try { await fetch('/api/attendee/logout', { method: 'POST' }) } catch { /* ignore */ }
    showToast('Signed out.', 'info')
    router.replace(ATTENDEE_LOGIN)
  }

  // Attendee Auth Batch F (F1) — ends every session for this attendee (all devices). Unlike a plain logout,
  // a failure is SAID, and the attendee stays where they are: "signed out everywhere" must never be claimed
  // when the revocation did not happen.
  async function handleLogoutEverywhere() {
    let ok = false
    try { ok = (await fetch('/api/attendee/auth/sessions', { method: 'POST' })).ok } catch { /* network */ }
    if (!ok) { showToast('Couldn’t sign out of all devices. Please try again.', 'error'); return }
    showToast('Signed out on all devices.', 'info')
    router.replace(ATTENDEE_LOGIN)
  }

  if (state === 'error') {
    return (
      <div className="flex h-screen items-center justify-center bg-background p-4">
        <div role="alert" className="flex max-w-sm flex-col items-center gap-3 rounded-2xl border border-destructive/30 bg-destructive/5 px-6 py-8 text-center">
          <AlertCircle className="size-6 text-destructive" aria-hidden />
          <p className="text-[13.5px] text-destructive">We couldn’t check your sign-in. Check your connection and try again.</p>
          <button type="button" onClick={checkSession} className="rounded-lg border border-border bg-card px-4 py-2 text-[13px] font-medium text-foreground hover:bg-muted">
            Try again
          </button>
        </div>
      </div>
    )
  }

  if (state !== 'authed') {
    return (
      <div className="flex h-screen items-center justify-center bg-background">
        <div className="size-7 animate-spin rounded-full border-2 border-border border-t-primary" aria-label="Loading" />
      </div>
    )
  }

  const initial = (email[0] ?? 'A').toUpperCase()

  return (
    <div className="min-h-screen bg-background">
      {/* M2-9 · #1 — FIRST in DOM order, so it is the first tab stop (before the mobile menu button and the sidebar) */}
      <AttendeeSkipLink />
      {/* ── Top bar ── */}
      <header className="sticky top-0 z-40 flex h-[56px] items-center gap-3 border-b border-border bg-card px-4 shadow-sm md:px-6">
        <button
          ref={menuButtonRef}
          type="button"
          onClick={() => setDrawer(true)}
          className={cn('flex size-9 items-center justify-center rounded-lg text-muted-foreground hover:bg-muted md:hidden', FOCUS_RING)}
          aria-label="Open menu"
          aria-haspopup="dialog"
          aria-expanded={drawer}
          aria-controls={drawer ? drawerId : undefined}
        >
          <Menu className="size-5" aria-hidden />
        </button>
        <div className="flex items-center gap-2.5">
          <div className="flex size-7 items-center justify-center rounded-[7px] text-primary-foreground shadow-sm" style={{ backgroundImage: 'var(--primary-gradient)' }} aria-hidden>
            <span className="text-[9px] font-extrabold tracking-[0.1em]">RD</span>
          </div>
          <span className="text-[14px] font-bold tracking-tight text-foreground">RegisterDesk</span>
        </div>
        <div className="ml-auto flex items-center gap-2 rounded-lg border border-border bg-muted/40 px-3 py-1.5">
          <div className="flex size-6 items-center justify-center rounded-full text-[10px] font-bold text-primary-foreground" style={{ backgroundImage: 'var(--primary-gradient)' }} aria-hidden>{initial}</div>
          <span className="hidden max-w-[180px] truncate text-[13px] font-medium text-foreground sm:block">{email}</span>
        </div>
      </header>

      <div className="mx-auto flex max-w-6xl gap-0 md:gap-6 md:px-6 md:py-6">
        {/* ── Desktop sidebar ── */}
        <aside className="hidden w-56 shrink-0 md:block">
          <nav className="sticky top-[72px] flex flex-col gap-1" aria-label="Attendee navigation">
            <AttendeeNavLinks pathname={pathname} />
            <LogoutButton onLogout={handleLogout} onLogoutEverywhere={handleLogoutEverywhere} />
          </nav>
        </aside>

        {/* ── Mobile drawer ── */}
        {drawer && (
          <AttendeeMobileDrawer
            containerRef={drawerRef} id={drawerId} titleId={drawerTitleId}
            pathname={pathname} onClose={closeDrawer} onLogout={handleLogout} onLogoutEverywhere={handleLogoutEverywhere}
          />
        )}

        {/* ── Content ── M2-9 · #1: the skip link's target. tabIndex -1 so activating the link moves FOCUS here (not
            just the scroll position); scroll-mt clears the sticky 56px top bar. */}
        <main id={ATTENDEE_MAIN_ID} tabIndex={-1} className="min-w-0 flex-1 scroll-mt-[72px] px-4 py-5 focus:outline-none md:px-0 md:py-0">{children}</main>
      </div>
    </div>
  )
}

/** M2-9 · #1 — the id of the portal's ONE <main>; the skip link's target. The same id the public and organizer shells
 *  use; those shells never render inside the attendee portal, so it is unique on every attendee page. */
export const ATTENDEE_MAIN_ID = 'main-content'

/**
 * M2-9 · #1 — "Skip to main content". The repo's existing pattern (organizer dashboard layout, public SkipToContent):
 * sr-only until keyboard-focused, then a normal control pinned top-left, ringed in the portal's accent (--primary).
 * A plain in-page link: Enter moves focus to <main tabIndex=-1>; no router, no script. Mouse users never see it.
 */
export function AttendeeSkipLink() {
  return (
    <a
      href={`#${ATTENDEE_MAIN_ID}`}
      className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-[100] focus:rounded-lg focus:border focus:border-border focus:bg-card focus:px-4 focus:py-2 focus:text-[13px] focus:font-medium focus:text-foreground focus:shadow-lg focus:outline-none focus:ring-2 focus:ring-primary/60"
    >
      Skip to main content
    </a>
  )
}

/** The portal's nav items — shared by the desktop sidebar and the mobile drawer. */
export function AttendeeNavLinks({ pathname, onNavigate }: { pathname: string | null; onNavigate?: () => void }) {
  return <>{NAV.map(item => <NavLink key={item.href} {...item} pathname={pathname} onNavigate={onNavigate} />)}</>
}

/** The mobile navigation drawer (rendered only while open). Behaviour is attached by the shell. */
export function AttendeeMobileDrawer({ containerRef, id, titleId, pathname, onClose, onLogout, onLogoutEverywhere }: {
  containerRef?: React.Ref<HTMLDivElement>; id: string; titleId: string; pathname: string | null
  onClose: () => void; onLogout: () => void; onLogoutEverywhere?: () => void
}) {
  return (
    <div ref={containerRef} id={id} className="fixed inset-0 z-50 md:hidden" role="dialog" aria-modal="true" aria-labelledby={titleId}>
      <div className="absolute inset-0 bg-black/40" onClick={onClose} aria-hidden />
      <nav className="absolute left-0 top-0 flex h-full w-64 flex-col gap-1 bg-card p-4 shadow-xl" aria-label="Attendee navigation">
        <div className="mb-2 flex items-center justify-between">
          <div className="flex items-center gap-2"><ShieldCheck className="size-4 text-primary" aria-hidden /><span id={titleId} className="text-[13px] font-semibold text-foreground">My Account</span></div>
          <button type="button" onClick={onClose} className={cn('rounded-md p-1 text-muted-foreground hover:bg-muted', FOCUS_RING)} aria-label="Close menu"><X className="size-4" aria-hidden /></button>
        </div>
        <AttendeeNavLinks pathname={pathname} onNavigate={onClose} />
        <LogoutButton onLogout={onLogout} onLogoutEverywhere={onLogoutEverywhere} />
      </nav>
    </div>
  )
}

function LogoutButton({ onLogout, onLogoutEverywhere }: { onLogout: () => void; onLogoutEverywhere?: () => void }) {
  return (
    <>
      <button type="button" onClick={onLogout} className={cn('mt-1 flex items-center gap-2.5 rounded-lg px-3 py-2 text-[13.5px] font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground', FOCUS_RING)}>
        <LogOut className="size-4" aria-hidden /> Logout
      </button>
      {onLogoutEverywhere && (
        <button type="button" onClick={onLogoutEverywhere} className={cn('flex items-center gap-2.5 rounded-lg px-3 py-2 text-[12.5px] font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground', FOCUS_RING)}>
          <LogOut className="size-4" aria-hidden /> Sign out of all devices
        </button>
      )}
    </>
  )
}

function NavLink({ href, label, icon: Icon, exact, pathname, onNavigate }: {
  href: string; label: string; icon: React.ElementType; exact?: boolean; pathname: string | null; onNavigate?: () => void
}) {
  const active = isNavActive(pathname, href, exact)
  return (
    <Link
      href={href}
      onClick={onNavigate}
      aria-current={active ? 'page' : undefined}
      className={cn(
        'flex items-center gap-2.5 rounded-lg px-3 py-2 text-[13.5px] font-medium transition-colors',
        active ? 'bg-primary/[0.08] text-primary' : 'text-muted-foreground hover:bg-muted hover:text-foreground',
        FOCUS_RING,
      )}
    >
      <Icon className="size-4" aria-hidden /> {label}
    </Link>
  )
}
