// F2 · Reports uses a REPORTING scope; the live dashboard keeps its own.
//
// Production: Reports showed 9 registrations / ₹2,500 for the workspace while the
// Registrations page showed 12 and the finished event alone had taken ₹2,000 — because
// Reports reused /api/organizer/dashboard, whose workspace set (`isArchivedTabEvent`)
// excludes completed, cancelled, unpublished and archived events by design.

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const read  = (p: string) => readFileSync(resolve(process.cwd(), p), 'utf8')
const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\{\/\*[\s\S]*?\*\/\}/g, '').replace(/^\s*\/\/.*$/gm, '')

const ROUTE   = strip(read('app/api/organizer/dashboard/route.ts'))
const REPORTS = strip(read('app/(dashboard)/dashboard/reports/page.tsx'))
const HOME    = strip(read('app/(dashboard)/dashboard/page.tsx'))

describe('the route — reporting scope is opt-in and narrow', () => {
  it('is selected only by ?scope=reporting, archived only by includeArchived=1', () => {
    expect(ROUTE).toMatch(/const reportingScope\s+= req\.nextUrl\.searchParams\.get\('scope'\) === 'reporting'/)
    expect(ROUTE).toMatch(/const includeArchived = reportingScope && req\.nextUrl\.searchParams\.get\('includeArchived'\) === '1'/)
    expect(ROUTE).toMatch(/inReportingScope\(d, includeArchived\)/)
  })
  it('the live dashboard rule is unchanged when the parameter is absent', () => {
    expect(ROUTE).toMatch(/: drafts\.filter\(d => d\.publishedAt && !isArchivedTabEvent\(d\)\)/)
    expect(ROUTE).toMatch(/: \(visibleStatuses\.has\(deriveLifecycleStatus\(d\)\) && !isArchivedTabEvent\(d\)\)/)
  })
  it('the reporting aggregate set is still "ever published" — drafts add no registrations', () => {
    expect(ROUTE).toMatch(/\? drafts\.filter\(d => d\.publishedAt && inReportingScope\(d, includeArchived\)\)/)
  })
  it('an explicit event selection still wins over either scope', () => {
    expect(ROUTE).toMatch(/\.filter\(d => scoped \|\| \(reportingScope/)
  })
  it('echoes what the report includes', () => {
    expect(ROUTE).toMatch(/reporting:\s+reportingScope \? \{ includeArchived \} : null/)
  })
})

describe('the Reports page', () => {
  it('requests the reporting scope for the workspace view, with the toggle', () => {
    expect(REPORTS).toContain("const REPORT_ENDPOINT = '/api/organizer/dashboard'")
    expect(REPORTS).toMatch(/\$\{REPORT_ENDPOINT\}\?scope=reporting\$\{includeArchived \? '&includeArchived=1' : ''\}/)
    expect(REPORTS).toMatch(/Include archived events/)
    expect(REPORTS).toMatch(/useState\(false\)/)
    expect(REPORTS).toMatch(/reportKey, includeArchived\]\)/)
  })
  it('a selected event still uses the event-scoped request', () => {
    expect(REPORTS).toMatch(/\$\{REPORT_ENDPOINT\}\?eventId=\$\{encodeURIComponent\(reqEvent\)\}/)
  })
  it('counts drafts, reviews and changes-requested as not yet published', () => {
    expect(REPORTS).toMatch(/PRE_PUBLICATION = new Set<string>\(\['draft', 'pending_review', 'changes_requested'\]\)/)
    expect(REPORTS).toMatch(/!PRE_PUBLICATION\.has\(e\.lifecycleStatus\)/)
  })
  it('workspace fill rate covers live events only', () => {
    expect(REPORTS).toMatch(/LIVE_LIFECYCLES = new Set<string>\(\['published', 'registration_closed'\]\)/)
    expect(REPORTS).toMatch(/selectedEventId !== null \|\| LIVE_LIFECYCLES\.has\(e\.lifecycleStatus\)/)
    expect(REPORTS).toMatch(/across live events with capacity/)
  })
  it('the status breakdown lists every lifecycle, archived only when included', () => {
    for (const s of ['draft', 'pending_review', 'changes_requested', 'published', 'registration_closed',
                     'completed', 'cancelled', 'unpublished', 'archived']) {
      expect(REPORTS).toContain(`'${s}'`)
    }
    expect(REPORTS).toMatch(/STATUS_BREAKDOWN\.filter\(s => includeArchived \|\| s !== 'archived'\)/)
  })
  it('documents the difference from the Registrations page (waitlist, archived)', () => {
    expect(REPORTS).toMatch(/waitlisted registrations, which the Registrations page total does not/)
  })
})

describe('the shared reporting predicate', () => {
  it('keeps finished, cancelled and unpublished events; archived (incl. legacy) only when asked', async () => {
    const { inReportingScope, isArchivedTabEvent } = await import('@/lib/events/listingTabs')
    for (const ls of ['published', 'registration_closed', 'completed', 'cancelled', 'unpublished']) {
      expect(inReportingScope({ publishedAt: 1, lifecycleStatus: ls, status: 'published' }, false), ls).toBe(true)
    }
    const modern = { publishedAt: 1, lifecycleStatus: 'archived', status: 'draft', archivedAt: 1 }
    const legacy = { publishedAt: 1, status: 'published', archivedAt: 1 }
    expect(inReportingScope(modern, false)).toBe(false)
    expect(inReportingScope(legacy, false)).toBe(false)
    expect(inReportingScope(modern, true)).toBe(true)
    // The live dashboard predicate is unchanged.
    expect(isArchivedTabEvent({ publishedAt: 1, lifecycleStatus: 'completed', status: 'published' })).toBe(true)
  })
})

describe('the live dashboard never asks for the reporting scope', () => {
  it('home page', () => {
    expect(HOME).not.toContain('scope=reporting')
  })
})
