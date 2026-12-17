// Conference event page — the layout rules behind the 2026-12-17 UI repair.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { joinPlace, hallName } from '@/components/event-templates/conference/editorial/place'
import { ConferenceHero, type ConferenceHeroProps } from '@/components/event-templates/conference/ConferenceHero'
import type { PhysicalVenueConfig } from '@/components/wizard/eventDetailsConfig'

const physical = (x: Partial<PhysicalVenueConfig> = {}): PhysicalVenueConfig => ({
  name: 'Grand Hall', addressLine1: '', addressLine2: '', city: 'Bengaluru', state: 'Karnataka', country: 'India',
  pincode: '', mapsLink: '', instructions: '', maps: { layoutImageUrl: '', parkingMapUrl: '', entryGateMapUrl: '' }, ...x,
})
const hero = (x: Partial<ConferenceHeroProps> = {}) => renderToStaticMarkup(createElement(ConferenceHero, {
  title: 'Summit', tagline: '', bannerUrl: '', startDate: '2027-01-26', startTime: '09:00', endDate: '2027-01-26', slug: 's',
  venueName: 'Grand Hall, Bengaluru', venueType: 'physical', physical: physical(), registrationOpen: true, isFreeEvent: false,
  passes: [], speakers: [], agenda: [], tracks: [], totalAttendees: 0, showAttendeeCount: false, ...x,
}))

describe('joinPlace — an address never repeats itself', () => {
  it('drops a city, state or PIN code that is already its own piece', () => {
    expect(joinPlace(['Grand Hall, Bengaluru', 'Bengaluru'])).toBe('Grand Hall, Bengaluru')
    expect(joinPlace(['IMA House, Chamrajpet, Bengaluru, Karnataka 560018', 'BENGALURU', 'Karnataka', '560018']))
      .toBe('IMA House, Chamrajpet, Bengaluru, Karnataka 560018')
  })
  it('keeps a city whose name only appears inside a street name, and skips blanks', () => {
    expect(joinPlace(['4 Delhi Gate Road', '', undefined, 'Delhi'])).toBe('4 Delhi Gate Road, Delhi')
    expect(joinPlace([])).toBe('')
  })
})

describe('hallName', () => {
  it("is the hall, never a hybrid event's online platform", () => {
    expect(hallName('hybrid', 'Zoom', physical())).toBe('Grand Hall')
    expect(hallName('hybrid', 'Zoom', physical({ name: '' }))).toBe('Bengaluru')
    expect(hallName('online', 'Zoom', physical())).toBe('')
    expect(hallName('physical', 'Venue TBA', undefined)).toBe('Venue TBA')
  })
})

describe('ConferenceHero', () => {
  it('names the city once', () => { expect(hero().match(/Bengaluru/g)).toHaveLength(1) })
  it('a paid event with no public pass is not shown as Free', () => {
    expect(hero({ hiddenPasses: { linkOnly: true, inviteOnly: false } })).toContain('By direct link')
    expect(hero({ hiddenPasses: { linkOnly: false, inviteOnly: true } })).toContain('By invitation')
    expect(hero()).toContain('To be announced')
    expect(hero()).not.toContain('>Free<')
    expect(hero({ isFreeEvent: true })).toContain('>Free<')
  })
  it('only links to a section it was given', () => {
    expect(hero()).not.toContain('#schedule')
    expect(hero({ secondaryAction: { href: '#schedule', label: 'View programme' } })).toContain('href="#schedule"')
  })
  it('draws the calendar menu outside the clipped info bar', () => {
    expect(readFileSync('components/event-templates/conference/ConferenceHero.tsx', 'utf8')).toMatch(/<AddToCalendarButton\s+floating/)
    expect(readFileSync('components/event-templates/shared/ui/AddToCalendarButton.tsx', 'utf8')).toContain('createPortal(menu, document.body)')
  })
})
