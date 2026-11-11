// RD-SEO-E2 · /events/[slug]/speak and /sponsor are indexable only while their form is OPEN.
//
// The rule mirrors the visitor's view (SpeakerApplyClient / SponsorApplyClient:
// `if (!enabled || closed)`), so the robots directive can never disagree with what renders.

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { isApplicationOpen } from '@/lib/events/applicationAvailability'

const ed = (speaker: Record<string, unknown> | undefined, sponsor?: Record<string, unknown>) =>
  ({ applications: { speaker, sponsor } })

describe('isApplicationOpen', () => {
  const TODAY = '2026-11-04'
  it('is closed when the organizer has not enabled the form', () => {
    expect(isApplicationOpen(ed({ enabled: false }), 'speaker', TODAY)).toBe(false)
    expect(isApplicationOpen(ed(undefined), 'speaker', TODAY)).toBe(false)
    expect(isApplicationOpen({}, 'sponsor', TODAY)).toBe(false)
    expect(isApplicationOpen(null, 'sponsor', TODAY)).toBe(false)
  })
  it('is open when enabled with no closing date, or a closing date today or later', () => {
    expect(isApplicationOpen(ed({ enabled: true }), 'speaker', TODAY)).toBe(true)
    expect(isApplicationOpen(ed({ enabled: true, closingDate: TODAY }), 'speaker', TODAY)).toBe(true)
    expect(isApplicationOpen(ed({ enabled: true, closingDate: '2026-12-01' }), 'speaker', TODAY)).toBe(true)
  })
  it('is closed once the closing date has passed — and reopens if the organizer extends it', () => {
    expect(isApplicationOpen(ed({ enabled: true, closingDate: '2026-11-03' }), 'speaker', TODAY)).toBe(false)
    expect(isApplicationOpen(ed({ enabled: true, closingDate: '2026-11-30' }), 'speaker', TODAY)).toBe(true)
  })
  it('speaker and sponsor are independent', () => {
    const both = ed({ enabled: true }, { enabled: false })
    expect(isApplicationOpen(both, 'speaker', TODAY)).toBe(true)
    expect(isApplicationOpen(both, 'sponsor', TODAY)).toBe(false)
  })
  it('uses the same closed test as the visitor-facing clients', () => {
    for (const f of ['app/events/[slug]/speak/SpeakerApplyClient.tsx', 'app/events/[slug]/sponsor/SponsorApplyClient.tsx']) {
      const src = readFileSync(f, 'utf8')
      expect(src, f).toContain("const closed = !!closingDate && new Date().toISOString().slice(0, 10) > closingDate")
      expect(src, f).toContain('if (!enabled || closed)')
    }
  })
})

describe('the pages keep working; only their robots directive depends on the state', () => {
  for (const [f, kind] of [['app/events/[slug]/speak/page.tsx', 'speaker'], ['app/events/[slug]/sponsor/page.tsx', 'sponsor']] as const) {
    const src = readFileSync(f, 'utf8')
    it(`${kind}: private wins (noindex, nofollow); closed → noindex, follow; open → indexable`, () => {
      expect(src).toContain("event?.visibility === 'private' ? { index: false, follow: false }")
      // SEO-1 — and a parent event that is no longer live (ended / completed / cancelled) is noindex too.
      expect(src).toContain(`!isIndexableLiveEvent(event) || !isApplicationOpen(ed, '${kind}') ? { index: false, follow: true } : undefined`)
    })
    it(`${kind}: the form and its notice are unchanged — the page still renders for every public event`, () => {
      expect(src).toContain('enabled={enabled}')
      expect(src).toContain('canExposePublicEvent(event.lifecycleStatus)')
    })
  }
})
