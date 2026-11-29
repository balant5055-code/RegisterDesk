'use client'

// Enterprise Global Search & Admin Command Palette (GA-2 S6).
//
// Reuse-first: the search FANS OUT to the EXISTING bounded admin list endpoints
// (organizers / licenses / coupons) + the one thin events endpoint — no new search
// engine, no duplicated queries, no collection scans. Navigation-only quick actions.
// Recent searches and pinned results are LOCAL (localStorage). Participants /
// payments / jobs are intentionally omitted (no global text index — see the page).

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { auth } from '@/lib/firebase/auth'
import { cn } from '@/lib/utils/cn'
import { IconButton } from '@/components/ui'
import {
  Search, X, Loader2, Building2, CalendarDays, KeyRound, Pin, PinOff,
  CornerDownLeft, Clock, LayoutGrid, ArrowRight,
} from 'lucide-react'
import { StatusPill } from '@/components/admin'
import type { PillTone } from '@/components/admin'
import type { LucideIcon } from 'lucide-react'
// RD-ADMIN-CLOSURE-01 · the ONE admin IA. This file no longer keeps a copy of it.
import { ADMIN_SIDEBAR_NAV } from '@/config/navigation'
import type { AdminOrganizerSummary, AdminOrganizersListResponse } from '@/lib/admin/organizerTypes'
import type { LicenseRow, LicenseListResponse } from '@/lib/admin/licenseAdminTypes'
import type { CouponView, CouponListResponse } from '@/lib/admin/licenseCenterTypes'
import type { EventSearchResponse } from '@/lib/admin/globalSearchTypes'

// ─── Result model ─────────────────────────────────────────────────────────────

export type ResultGroup = 'Organizers' | 'Events' | 'Commerce' | 'Navigation'

export interface QuickAction { label: string; href: string }
export interface SearchResult {
  id:       string
  group:    ResultGroup
  type:     string
  title:    string
  subtitle: string
  status:   string | null
  tone:     PillTone
  href:     string
  actions:  QuickAction[]
}

const GROUP_ICON: Record<ResultGroup, LucideIcon> = {
  Organizers: Building2, Events: CalendarDays, Commerce: KeyRound, Navigation: LayoutGrid,
}

// ─── Navigation, DERIVED from the sidebar IA ──────────────────────────────────
//
// ═══ WHY THIS IS NOT A LIST ANY MORE ═════════════════════════════════════════
// RD-ADMIN-IA-01 found ⌘K knew only 15 of 26 admin destinations. Media Credits — the whole
// refund, grant and reconciliation console — was among the 11 it could not find, along with
// Incidents, Support, Clawbacks, Top-ups, Pricing Operations, Finance Reports, Reminders,
// Communication Center, ID Migration and Global Search itself.
//
// The cause was not an oversight in any one sprint: this file kept its OWN hand-maintained
// copy of the admin map, so every page added since it was written silently missed the
// palette. `ADMIN_ALL_NAV` already existed in config/navigation.ts and is documented there
// as being "for active-state lookups and command-palette style enumeration" — the single
// source of truth was built and then not used.
//
// Deriving from it means a page added to the sidebar is findable in ⌘K and on Global Search
// the same day, with no second edit and nothing to forget.

interface NavItem { title: string; subtitle: string; href: string; keywords: string }

export const GLOBAL_NAV: { section: string; items: NavItem[] }[] = ADMIN_SIDEBAR_NAV.map(g => ({
  // The palette's sections ARE the sidebar's groups, so the two surfaces describe the
  // platform with the same words.
  section: g.label,
  items: g.items.map(i => ({
    title:    i.label,
    subtitle: i.description ?? '',
    href:     i.href,
    // Lower-cased once here because `navResults` matches against a lower-cased query.
    keywords: (i.keywords ?? '').toLowerCase(),
  })),
}))

const ALL_NAV: (NavItem & { section: string })[] =
  GLOBAL_NAV.flatMap(g => g.items.map(i => ({ ...i, section: g.section })))

function navResults(q: string): SearchResult[] {
  const ql = q.trim().toLowerCase()
  const items = ql
    ? ALL_NAV.filter(i => i.title.toLowerCase().includes(ql) || i.subtitle.toLowerCase().includes(ql) || i.keywords.includes(ql))
    : ALL_NAV
  return items.map(i => ({
    id: `nav:${i.href}`, group: 'Navigation', type: i.section, title: i.title, subtitle: i.subtitle,
    status: null, tone: 'neutral', href: i.href, actions: [],
  }))
}

// ─── Data fetch (reuses existing endpoints; coupons cached per session) ────────

async function token(): Promise<string> {
  const u = auth.currentUser
  if (!u) throw new Error('Not authenticated')
  return u.getIdToken()
}
async function getJson<T>(url: string, bearer: string): Promise<T | null> {
  try {
    const res = await fetch(url, { headers: { authorization: `Bearer ${bearer}` }, cache: 'no-store' })
    if (!res.ok) return null
    return await res.json() as T
  } catch { return null }
}

let couponCache: CouponView[] | null = null
async function loadCoupons(bearer: string): Promise<CouponView[]> {
  if (couponCache) return couponCache
  const d = await getJson<CouponListResponse>('/api/admin/license-coupons?includeArchived=1', bearer)
  couponCache = d?.coupons ?? []
  return couponCache
}

const orgTone = (s: string): PillTone => (s === 'active' ? 'success' : s === 'suspended' ? 'warning' : 'danger')
const licTone = (s: string): PillTone => (s === 'active' ? 'success' : s === 'pending' ? 'warning' : 'danger')

async function runSearch(q: string): Promise<SearchResult[]> {
  const bearer = await token()
  const [orgs, lics, evs, coupons] = await Promise.all([
    getJson<AdminOrganizersListResponse>(`/api/admin/organizers?pageSize=6&search=${encodeURIComponent(q)}`, bearer),
    getJson<LicenseListResponse>(`/api/admin/licenses?pageSize=6&search=${encodeURIComponent(q)}`, bearer),
    getJson<EventSearchResponse>(`/api/admin/search/events?q=${encodeURIComponent(q)}`, bearer),
    loadCoupons(bearer),
  ])

  const out: SearchResult[] = []
  const ql = q.toLowerCase()

  for (const o of (orgs?.items ?? []) as AdminOrganizerSummary[]) {
    out.push({
      id: `org:${o.uid}`, group: 'Organizers', type: 'Organizer',
      title: o.name || o.organizationName || o.uid, subtitle: o.email || o.organizationName || o.uid,
      status: o.accountStatus, tone: orgTone(o.accountStatus),
      href: `/admin/organizers/${o.uid}`, actions: [{ label: 'Licenses', href: '/admin/licenses' }],
    })
  }
  for (const e of evs?.events ?? []) {
    out.push({
      id: `ev:${e.slug}`, group: 'Events', type: 'Event', title: e.name, subtitle: e.slug,
      status: e.lifecycleStatus, tone: e.lifecycleStatus === 'published' ? 'success' : 'neutral',
      href: `/admin/events/${e.slug}`,
      actions: e.organizerUid ? [{ label: 'Organizer 360', href: `/admin/organizers/${e.organizerUid}` }] : [],
    })
  }
  for (const l of (lics?.items ?? []) as LicenseRow[]) {
    out.push({
      id: `lic:${l.eventId}`, group: 'Commerce', type: 'License',
      title: l.eventName, subtitle: `${l.tier} · ${l.organizerName || l.organizerEmail}`,
      status: l.displayStatus, tone: licTone(l.displayStatus),
      href: `/admin/events/${l.eventId}`,
      actions: [{ label: 'License Center', href: '/admin/license-center' }, ...(l.organizerUid ? [{ label: 'Organizer 360', href: `/admin/organizers/${l.organizerUid}` }] : [])],
    })
  }
  for (const c of coupons.filter(c => c.code.toLowerCase().includes(ql) || c.campaign.toLowerCase().includes(ql) || c.description.toLowerCase().includes(ql)).slice(0, 6)) {
    out.push({
      id: `coupon:${c.code}`, group: 'Commerce', type: 'Coupon', title: c.code,
      subtitle: c.campaign || c.description || `${c.type} coupon`, status: c.lifecycle,
      tone: c.lifecycle === 'active' ? 'success' : c.lifecycle === 'paused' ? 'warning' : 'neutral',
      href: '/admin/license-center', actions: [],
    })
  }
  return out
}

// ─── Search hook (debounced) ────────────────────────────────────────────────

export function useGlobalSearch(query: string): { results: SearchResult[]; loading: boolean } {
  const [results, setResults] = useState<SearchResult[]>([])
  const [loading, setLoading] = useState(false)

  useEffect(() => {
    const q = query.trim()
    let alive = true
    const t = setTimeout(() => {
      if (!alive) return
      if (q.length < 2) { setResults([]); setLoading(false); return }
      setLoading(true)
      void (async () => {
        const r = await runSearch(q).catch(() => [])
        if (alive) { setResults(r); setLoading(false) }
      })()
    }, 250)
    return () => { alive = false; clearTimeout(t) }
  }, [query])

  return { results, loading }
}

// ─── Local history + pins (localStorage) ────────────────────────────────────

// ═══ RD-SRCH-NTF WP1 · SEC-3 — SCOPED, MINIMAL, CLEARED ON SIGN-OUT ════════════
// The history used to live under two origin-wide keys, shared by every admin who ever used the
// browser and kept after sign-out, and a pin stored the whole row — an organizer's e-mail in its
// subtitle. Now:
//   • keys are per admin uid  (`rd_admin_search_recent:{uid}`, `rd_admin_search_pinned:{uid}`);
//     the two legacy unscoped keys are deleted on first load (they cannot be attributed);
//   • a pin stores only what re-opening it needs — id, group, type, title, href. No subtitle,
//     status or quick actions (those carried e-mails / names and went stale anyway);
//   • a query shaped like an e-mail address or a phone number is never written to history;
//   • every `rd_admin_search_*` key is removed at sign-out (clearAdminSearchHistory).

export const SEARCH_HISTORY_PREFIX = 'rd_admin_search_'
export const LEGACY_SEARCH_KEYS = ['rd_admin_search_recent', 'rd_admin_search_pinned'] as const
export const searchHistoryKeys = (uid: string) => ({
  recent: `${SEARCH_HISTORY_PREFIX}recent:${uid}`,
  pinned: `${SEARCH_HISTORY_PREFIX}pinned:${uid}`,
})

const EMAIL_SHAPED = /[^\s@]+@[^\s@]+\.[^\s@]+/
/** An e-mail address, or 7+ digits once spaces / + / - / . / ( ) are removed. Never stored. */
export function isContactShapedQuery(q: string): boolean {
  const t = q.trim()
  if (EMAIL_SHAPED.test(t)) return true
  return /^[\d\s+\-().]+$/.test(t) && t.replace(/\D/g, '').length >= 7
}

/** The only fields a pin keeps. Anything else in a stored pin (older builds) is dropped on read. */
export function toStoredPin(r: Pick<SearchResult, 'id' | 'group' | 'type' | 'title' | 'href'>): SearchResult {
  return { id: r.id, group: r.group, type: r.type, title: r.title, href: r.href, subtitle: '', status: null, tone: 'neutral', actions: [] }
}
export function sanitizeStoredPins(raw: unknown): SearchResult[] {
  if (!Array.isArray(raw)) return []
  return raw.filter((p): p is SearchResult => !!p && typeof p === 'object'
    && typeof (p as SearchResult).id === 'string' && typeof (p as SearchResult).href === 'string'
    && typeof (p as SearchResult).title === 'string' && typeof (p as SearchResult).type === 'string')
    .map(toStoredPin).slice(0, 12)
}
export function sanitizeStoredRecent(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  return raw.filter((q): q is string => typeof q === 'string' && q.trim().length >= 2 && !isContactShapedQuery(q)).slice(0, 8)
}

type KeyStore = Pick<Storage, 'getItem' | 'setItem' | 'removeItem' | 'key' | 'length'>
const browserStore = (): KeyStore | null => { try { return typeof localStorage === 'undefined' ? null : localStorage } catch { return null } }

/** Removes EVERY admin search key (all admins' scoped keys + the legacy ones). Never throws. */
export function clearAdminSearchHistory(store: KeyStore | null = browserStore()): void {
  if (!store) return
  try {
    const keys: string[] = []
    for (let i = 0; i < store.length; i++) { const k = store.key(i); if (k && k.startsWith(SEARCH_HISTORY_PREFIX)) keys.push(k) }
    for (const k of keys) store.removeItem(k)
  } catch { /* storage unavailable */ }
}

function readLS(store: KeyStore | null, key: string): unknown {
  try { const v = store?.getItem(key); return v ? JSON.parse(v) as unknown : null } catch { return null }
}
function writeLS(store: KeyStore | null, key: string, v: unknown): void { try { store?.setItem(key, JSON.stringify(v)) } catch { /* quota */ } }

export function useSearchHistory() {
  const [recent, setRecent] = useState<string[]>([])
  const [pinned, setPinned] = useState<SearchResult[]>([])
  // The signed-in admin, read once at hydration (the admin layout renders only when authorised).
  const uidRef = useRef<string | null>(null)
  // Hydrate from localStorage after mount, deferred off the synchronous effect path.
  useEffect(() => {
    const t = setTimeout(() => {
      const store = browserStore()
      try { for (const k of LEGACY_SEARCH_KEYS) store?.removeItem(k) } catch { /* storage unavailable */ }
      const uid = auth.currentUser?.uid ?? null
      uidRef.current = uid
      if (!uid) return
      const keys = searchHistoryKeys(uid)
      const r = sanitizeStoredRecent(readLS(store, keys.recent))
      const p = sanitizeStoredPins(readLS(store, keys.pinned))
      writeLS(store, keys.pinned, p)   // migrates a pin stored by an older build to the minimal shape
      setRecent(r); setPinned(p)
    }, 0)
    return () => clearTimeout(t)
  }, [])

  const pushRecent = useCallback((q: string) => {
    const t = q.trim(); if (t.length < 2 || isContactShapedQuery(t)) return
    const uid = uidRef.current; if (!uid) return
    setRecent(prev => { const next = [t, ...prev.filter(x => x !== t)].slice(0, 8); writeLS(browserStore(), searchHistoryKeys(uid).recent, next); return next })
  }, [])
  const clearRecent = useCallback(() => {
    setRecent([])
    const uid = uidRef.current; if (uid) writeLS(browserStore(), searchHistoryKeys(uid).recent, [])
  }, [])
  const togglePin = useCallback((r: SearchResult) => {
    const uid = uidRef.current; if (!uid) return
    setPinned(prev => {
      const has = prev.some(p => p.id === r.id)
      const next = has ? prev.filter(p => p.id !== r.id) : [toStoredPin(r), ...prev].slice(0, 12)
      writeLS(browserStore(), searchHistoryKeys(uid).pinned, next)
      return next
    })
  }, [])
  const isPinned = useCallback((id: string) => pinned.some(p => p.id === id), [pinned])

  return { recent, pinned, pushRecent, clearRecent, togglePin, isPinned }
}

// ─── Shared result row ──────────────────────────────────────────────────────

export function ResultRow({ r, active, onNavigate, onPin, pinned }: {
  r: SearchResult; active?: boolean; onNavigate: (href: string) => void; onPin?: (r: SearchResult) => void; pinned?: boolean
}) {
  const Icon = GROUP_ICON[r.group]
  return (
    <div className={cn('group flex items-center gap-3 rounded-lg px-3 py-2 transition-colors', active ? 'bg-primary/[0.08]' : 'hover:bg-muted')}>
      <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      <button onClick={() => onNavigate(r.href)} className="flex min-w-0 flex-1 items-center gap-2 text-left">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2"><span className="truncate text-[13.5px] font-medium text-foreground">{r.title}</span>{r.status && <StatusPill tone={r.tone}>{r.status}</StatusPill>}</div>
          <div className="truncate text-[12px] text-muted-foreground">{r.type}{r.subtitle ? ` · ${r.subtitle}` : ''}</div>
        </div>
      </button>
      <div className="flex shrink-0 items-center gap-1">
        {r.actions.map(a => (
          <Link key={a.href + a.label} href={a.href} onClick={() => onNavigate(a.href)} className="hidden rounded-md border border-border px-2 py-1 text-[11px] font-medium text-muted-foreground hover:bg-muted hover:text-foreground sm:inline-flex">{a.label}</Link>
        ))}
        {onPin && <button onClick={() => onPin(r)} title={pinned ? 'Unpin' : 'Pin'} className="rounded-md p-1 text-muted-foreground opacity-0 transition-opacity hover:bg-muted group-hover:opacity-100">{pinned ? <PinOff className="size-3.5" /> : <Pin className="size-3.5" />}</button>}
        <button onClick={() => onNavigate(r.href)} className="rounded-md p-1 text-muted-foreground hover:bg-muted"><ArrowRight className="size-3.5" /></button>
      </div>
    </div>
  )
}

// ─── Command Palette (Ctrl/Cmd+K) ───────────────────────────────────────────

export function CommandPalette({ open, onClose }: { open: boolean; onClose: () => void }) {
  const router = useRouter()
  const [query, setQuery] = useState('')
  const [sel, setSel] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const { results, loading } = useGlobalSearch(query)
  const { recent, pinned, pushRecent, clearRecent, togglePin, isPinned } = useSearchHistory()

  const nav = useMemo(() => navResults(query), [query])
  const flat = useMemo(() => [...results, ...nav], [results, nav])

  useEffect(() => {
    if (!open) return
    // Restore focus to the invoking control when the palette closes (a11y).
    const prev = document.activeElement as HTMLElement | null
    const t = setTimeout(() => { setQuery(''); setSel(0); inputRef.current?.focus() }, 20)
    return () => { clearTimeout(t); prev?.focus?.() }
  }, [open])
  useEffect(() => { const t = setTimeout(() => setSel(0), 0); return () => clearTimeout(t) }, [query])

  const navigate = useCallback((href: string) => { pushRecent(query); onClose(); router.push(href) }, [pushRecent, query, onClose, router])

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { onClose(); return }
      if (e.key === 'ArrowDown') { e.preventDefault(); setSel(s => Math.min(s + 1, flat.length - 1)) }
      else if (e.key === 'ArrowUp') { e.preventDefault(); setSel(s => Math.max(s - 1, 0)) }
      else if (e.key === 'Enter') { const r = flat[sel]; if (r) navigate(r.href) }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [open, flat, sel, navigate, onClose])

  if (!open) return null
  const showHistory = query.trim().length < 2
  const grouped: [ResultGroup, SearchResult[]][] = (['Organizers', 'Events', 'Commerce', 'Navigation'] as ResultGroup[])
    .map(g => [g, flat.filter(r => r.group === g)] as [ResultGroup, SearchResult[]]).filter(([, rs]) => rs.length > 0)
  let idx = -1

  return (
    <div className="fixed inset-0 z-[60] flex items-start justify-center bg-black/50 p-4 pt-[10vh]" onClick={onClose}>
      <div role="dialog" aria-modal="true" aria-label="Global search" className="w-full max-w-2xl overflow-hidden rounded-2xl border border-border bg-card shadow-2xl" onClick={e => e.stopPropagation()}>
        <div className="flex items-center gap-2 border-b border-border px-4">
          <Search className="size-4 text-muted-foreground" aria-hidden />
          <input ref={inputRef} value={query} onChange={e => setQuery(e.target.value)} placeholder="Search organizers, events, licenses, coupons, pages…"
            aria-label="Search organizers, events, licenses, coupons and admin pages"
            className="w-full bg-transparent py-3.5 text-[14px] text-foreground outline-none placeholder:text-muted-foreground" />
          {loading && <Loader2 className="size-4 animate-spin text-muted-foreground" aria-hidden />}
          <IconButton onClick={onClose} aria-label="Close search"><X className="size-4" /></IconButton>
        </div>

        {/* Screen-reader status: loading + result count announced politely. */}
        <div aria-live="polite" className="sr-only">{loading ? 'Searching…' : query.trim().length >= 2 ? `${flat.length} result${flat.length === 1 ? '' : 's'}` : ''}</div>

        <div className="max-h-[60vh] overflow-y-auto p-2">
          {showHistory ? (
            <div className="space-y-3">
              {pinned.length > 0 && (
                <Section title="Pinned">
                  {pinned.map(r => <ResultRow key={r.id} r={r} onNavigate={navigate} onPin={togglePin} pinned />)}
                </Section>
              )}
              {recent.length > 0 && (
                <Section title="Recent searches" action={<button onClick={clearRecent} className="text-[11px] text-muted-foreground hover:text-foreground">Clear</button>}>
                  {recent.map(q => (
                    <button key={q} onClick={() => setQuery(q)} className="flex w-full items-center gap-3 rounded-lg px-3 py-1.5 text-left text-[13px] text-foreground hover:bg-muted"><Clock className="size-3.5 text-muted-foreground" />{q}</button>
                  ))}
                </Section>
              )}
              {GLOBAL_NAV.map(g => (
                <Section key={g.section} title={g.section}>
                  {g.items.map(i => {
                    idx++
                    return <ResultRow key={i.href} r={{ id: `nav:${i.href}`, group: 'Navigation', type: g.section, title: i.title, subtitle: i.subtitle, status: null, tone: 'neutral', href: i.href, actions: [] }} onNavigate={navigate} />
                  })}
                </Section>
              ))}
            </div>
          ) : flat.length === 0 && !loading ? (
            <div className="px-3 py-10 text-center text-[13px] text-muted-foreground">No results. Participants, payments and job records aren&apos;t globally searchable — open the workspace that scopes them.</div>
          ) : (
            <div className="space-y-3">
              {grouped.map(([g, rs]) => (
                <Section key={g} title={g}>
                  {rs.map(r => { idx++; const active = idx === sel; return <ResultRow key={r.id} r={r} active={active} onNavigate={navigate} onPin={togglePin} pinned={isPinned(r.id)} /> })}
                </Section>
              ))}
            </div>
          )}
        </div>

        <div className="flex items-center justify-between border-t border-border px-4 py-2 text-[11px] text-muted-foreground">
          <span className="flex items-center gap-1"><CornerDownLeft className="size-3" /> open · ↑↓ navigate · esc close</span>
          <Link href="/admin/search" onClick={onClose} className="hover:text-foreground">Full search →</Link>
        </div>
      </div>
    </div>
  )
}

function Section({ title, action, children }: { title: string; action?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div>
      <div className="flex items-center justify-between px-3 py-1"><p className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground/70">{title}</p>{action}</div>
      <div className="space-y-0.5">{children}</div>
    </div>
  )
}

// ─── Header trigger + global Ctrl/Cmd+K wiring (single mount point) ─────────

export function CommandPaletteRoot() {
  const [open, setOpen] = useState(false)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && (e.key === 'k' || e.key === 'K')) { e.preventDefault(); setOpen(o => !o) }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [])
  return (
    <>
      <button onClick={() => setOpen(true)} aria-label="Open global search"
        className="flex items-center gap-2 rounded-md border border-border bg-muted/40 px-2.5 py-1.5 text-[13px] font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground">
        <Search className="size-3.5" aria-hidden />
        <span className="hidden sm:inline">Search</span>
        <kbd className="hidden rounded border border-border bg-card px-1.5 py-0.5 text-[10px] font-semibold sm:inline">⌘K</kbd>
      </button>
      <CommandPalette open={open} onClose={() => setOpen(false)} />
    </>
  )
}
