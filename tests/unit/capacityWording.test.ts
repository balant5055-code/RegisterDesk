// F5 · Capacity wording — event capacity vs per-pass limits.
//
// Production: the header said "4% capacity" (7 of the event's licensed 200 — correct, and
// enforced by the booking gate via resolveTotalCapacity) while the Passes tab said "Unlimited
// capacity" and "No capacity limit — at least one pass accepts any number". The arithmetic was
// right; the Passes copy was untrue at event level. No enforcement changes here — wording only.

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const read  = (p: string) => readFileSync(resolve(process.cwd(), p), 'utf8')
const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\{\/\*[\s\S]*?\*\/\}/g, '').replace(/^\s*\/\/.*$/gm, '')

const TAB      = strip(read('app/(dashboard)/dashboard/events/[eventId]/tabs/PassesTab.tsx'))
const HEADER   = strip(read('app/(dashboard)/dashboard/events/[eventId]/EventCommandHeader.tsx'))
const SETTINGS = strip(read('app/(dashboard)/dashboard/events/[eventId]/tabs/SettingsTab.tsx'))

describe('F5 · the header names the event-level capacity', () => {
  it("labels the metric 'event capacity'", () => {
    expect(HEADER).toMatch(/label: 'event capacity'/)
    expect(HEADER).not.toMatch(/label: 'capacity',/)
  })
})

describe('F5 · the Passes tab never claims there is no limit when the event is capped', () => {
  it('the untrue sentences are gone', () => {
    expect(TAB).not.toContain("'Unlimited capacity'")
    expect(TAB).not.toMatch(/`No capacity limit — at least one/)
    expect(TAB).not.toContain("'No capacity limit'")
  })
  it('names the per-pass limit and the event cap that still applies', () => {
    expect(TAB).toMatch(/No per-\$\{noun\.one\} limit — capped by event capacity/)
    expect(TAB).toMatch(/No per-pass limit — the event capacity applies/)
    expect(TAB).toMatch(/'Event capacity'/)
    expect(TAB).toMatch(/No pass limit/)
  })
  it('uses the SAME event-capacity resolver as the header', () => {
    expect(TAB).toMatch(/capacityView as eventCapacityView } from '@\/lib\/events\/eventOverview'/)
    expect(TAB).toMatch(/eventCapacityView\(event\)/)
  })
  it('only an event with NO event cap may say there is no limit at all', () => {
    expect(TAB).toMatch(/No per-\$\{noun\.one\} or event capacity limit/)
  })
})

describe('F5 · Settings', () => {
  it('a pass without its own limit reads "No pass limit", not "Unlimited"', () => {
    expect(SETTINGS).toMatch(/p\.unlimited \? 'No pass limit'/)
  })
})

describe('F5 · enforcement is untouched', () => {
  it('the gate still enforces the event-level capacity', () => {
    expect(read('lib/registrations/gate.ts')).toMatch(/resolveTotalCapacity/)
  })
})
