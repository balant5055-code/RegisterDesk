// RD-SRCH-NTF WP1 · SEC-3 — the Super Admin search history is scoped per admin, minimal, never
// stores contact-shaped queries, and is wiped at sign-out.
//
// The helpers are the ones the palette itself uses (components/admin/commandPalette.tsx); storage is
// an in-memory Storage, so every assertion is about what would actually be written to the browser.

import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

vi.mock('@/lib/firebase/auth', () => ({ auth: { currentUser: null } }))

const {
  searchHistoryKeys, LEGACY_SEARCH_KEYS, SEARCH_HISTORY_PREFIX, isContactShapedQuery,
  toStoredPin, sanitizeStoredPins, sanitizeStoredRecent, clearAdminSearchHistory,
} = await import('@/components/admin/commandPalette')
type Result = import('@/components/admin/commandPalette').SearchResult

class MemStore {
  private m = new Map<string, string>()
  get length() { return this.m.size }
  key(i: number) { return [...this.m.keys()][i] ?? null }
  getItem(k: string) { return this.m.has(k) ? this.m.get(k)! : null }
  setItem(k: string, v: string) { this.m.set(k, v) }
  removeItem(k: string) { this.m.delete(k) }
  keys() { return [...this.m.keys()].sort() }
}

const organizerRow: Result = {
  id: 'org:uid-1', group: 'Organizers', type: 'Organizer', title: 'Acme Events',
  subtitle: 'owner@acme.example', status: 'active', tone: 'success',
  href: '/admin/organizers/uid-1', actions: [{ label: 'Licenses', href: '/admin/licenses' }],
}

describe('SEC-3 · keys are scoped per admin', () => {
  it('derives both keys from the admin uid, under the shared prefix', () => {
    expect(searchHistoryKeys('admin-A')).toEqual({ recent: 'rd_admin_search_recent:admin-A', pinned: 'rd_admin_search_pinned:admin-A' })
    expect(searchHistoryKeys('admin-A').recent).not.toBe(searchHistoryKeys('admin-B').recent)
    for (const k of Object.values(searchHistoryKeys('x'))) expect(k.startsWith(SEARCH_HISTORY_PREFIX)).toBe(true)
  })
  it('names the two legacy (unscoped) keys that the palette deletes on load', () => {
    expect([...LEGACY_SEARCH_KEYS]).toEqual(['rd_admin_search_recent', 'rd_admin_search_pinned'])
  })
})

describe('SEC-3 · contact-shaped queries are never stored', () => {
  it.each([
    'owner@acme.example', '  someone@x.io ', 'a.b+tag@mail.example.org',
    '9876543210', '+91 98765 43210', '(080) 2345-6789', '098.765.4321',
  ])('%s is contact-shaped', q => expect(isContactShapedQuery(q)).toBe(true))
  it.each(['acme', 'Acme Events 2026', 'EVT-2026-01', 'lic_abc123', 'summer run', '2026', '12345'])(
    '%s is an ordinary query', q => expect(isContactShapedQuery(q)).toBe(false))
  it('a stored recent list from an older build is cleaned on read', () => {
    expect(sanitizeStoredRecent(['acme', 'owner@acme.example', '9876543210', 'x', 42, 'gala'])).toEqual(['acme', 'gala'])
    expect(sanitizeStoredRecent('not a list')).toEqual([])
  })
})

describe('SEC-5 · a pin keeps only what reopening it needs', () => {
  it('drops the subtitle (an organizer e-mail), status and quick actions', () => {
    const p = toStoredPin(organizerRow)
    expect(p).toEqual({
      id: 'org:uid-1', group: 'Organizers', type: 'Organizer', title: 'Acme Events', href: '/admin/organizers/uid-1',
      subtitle: '', status: null, tone: 'neutral', actions: [],
    })
    expect(JSON.stringify(p)).not.toContain('@')
  })
  it('migrates pins written by an older build (full rows) to the minimal shape, and drops junk', () => {
    const migrated = sanitizeStoredPins([organizerRow, { id: 1 }, null, { ...organizerRow, id: 'org:uid-2', href: '/admin/organizers/uid-2' }])
    expect(migrated.map(p => p.id)).toEqual(['org:uid-1', 'org:uid-2'])
    expect(JSON.stringify(migrated)).not.toContain('owner@acme.example')
    expect(sanitizeStoredPins({})).toEqual([])
  })
  it('keeps at most 12 pins', () => {
    const many = Array.from({ length: 20 }, (_, i) => ({ ...organizerRow, id: `org:${i}` }))
    expect(sanitizeStoredPins(many)).toHaveLength(12)
  })
})

describe('SEC-3 · sign-out wipes every admin search key', () => {
  it('removes all admins\' scoped keys and the legacy keys, and nothing else', () => {
    const s = new MemStore()
    s.setItem('rd_admin_search_recent', '["old"]')
    s.setItem('rd_admin_search_pinned', '[]')
    s.setItem(searchHistoryKeys('admin-A').recent, '["acme"]')
    s.setItem(searchHistoryKeys('admin-A').pinned, '[]')
    s.setItem(searchHistoryKeys('admin-B').recent, '["gala"]')
    s.setItem('rd_theme', 'dark')                       // unrelated — must survive
    s.setItem('organizer_draft', '{}')
    clearAdminSearchHistory(s)
    expect(s.keys()).toEqual(['organizer_draft', 'rd_theme'])
  })
  it('never throws when storage is missing or broken', () => {
    expect(() => clearAdminSearchHistory(null)).not.toThrow()
    const broken = { length: 1, key: () => { throw new Error('denied') }, getItem: () => null, setItem: () => {}, removeItem: () => {} }
    expect(() => clearAdminSearchHistory(broken)).not.toThrow()
  })
  it('the admin layout wipes the history BEFORE signing out', () => {
    const src = readFileSync(join(process.cwd(), 'app/(admin)/layout.tsx'), 'utf8')
    const fn = src.slice(src.indexOf('async function handleSignOut'))
    const wipe = fn.indexOf('clearAdminSearchHistory()'), out = fn.indexOf('await signOut(auth)')
    expect(wipe).toBeGreaterThan(-1)
    expect(out).toBeGreaterThan(wipe)
  })
  it('the palette deletes the legacy keys on load and writes only through the scoped keys', () => {
    const src = readFileSync(join(process.cwd(), 'components/admin/commandPalette.tsx'), 'utf8')
    expect(src).toMatch(/for \(const k of LEGACY_SEARCH_KEYS\) store\?\.removeItem\(k\)/)
    // no write to a fixed (unscoped) key remains
    expect(src).not.toMatch(/writeLS\([^)]*RECENT_KEY|writeLS\([^)]*PIN_KEY/)
    expect(src).toMatch(/pushRecent = useCallback\(\(q: string\) => \{\s*const t = q\.trim\(\); if \(t\.length < 2 \|\| isContactShapedQuery\(t\)\) return/)
  })
})
