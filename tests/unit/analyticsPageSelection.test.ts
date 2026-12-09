// F13 · The Analytics landing page follows the workspace event selection.
//
// Production: /dashboard/analytics opened on "Lorem" while the header switcher showed the
// marathon. The page kept its own picker, seeded from `/api/organizer/licenses` — a query with
// no orderBy, so Firestore returned licences in document-id (slug) order — and selected
// `opts[0]`. Every Analytics MODULE already reads the shared EventContext (useAnalyticsScope);
// this page was the one surface that did not.

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const read  = (p: string) => readFileSync(resolve(process.cwd(), p), 'utf8')
const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\{\/\*[\s\S]*?\*\/\}/g, '').replace(/^\s*\/\/.*$/gm, '')
const PAGE  = strip(read('app/(dashboard)/dashboard/analytics/page.tsx'))

describe('F13 · Analytics page selection', () => {
  it('reads the shared event context, not a page-local list', () => {
    expect(PAGE).toMatch(/useEventContext\(\)/)
    expect(PAGE).toMatch(/selectedEvent\?\.slug/)
  })

  it('never seeds its selection from the unordered licences endpoint', () => {
    expect(PAGE).not.toContain('/api/organizer/licenses')
    expect(PAGE).not.toMatch(/opts\[0\]/)
    expect(PAGE).not.toMatch(/setEventId\(/)
  })

  it('uses the shared EventSelector instead of a local <select>', () => {
    expect(PAGE).toMatch(/<EventSelector\s*\/>/)
    expect(PAGE).not.toMatch(/<select\b/)
  })

  it('All events and unpublished events get an explicit select-an-event state', () => {
    expect(PAGE).toMatch(/isAllEvents/)
    expect(PAGE).toMatch(/Select a single event to see its analytics/)
    expect(PAGE).toMatch(/not been published yet/)
  })

  it('a URL naming an event outside the workspace says so', () => {
    expect(PAGE).toMatch(/urlEventMissing/)
    expect(PAGE).toMatch(/not available in your workspace/)
  })

  it('analytics are requested only for a resolved single-event slug, after the list loads', () => {
    expect(PAGE).toMatch(/!loadingEvents && !isAllEvents \? \(selectedEvent\?\.slug \?\? ''\) : ''/)
    expect(PAGE).toMatch(/if \(!eventId\) return/)
  })

  it('a new selection clears the previous event\'s figures before loading', () => {
    expect(PAGE).toMatch(/setData\(null\); setLoading\(true\)/)
  })
})
