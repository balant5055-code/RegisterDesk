// RD-SETTINGS-06 (Phase 6) — the organizer Settings tab: operational controls + the content editors
// the event editor does not own, with one writer per field.
//   • rendered Settings for every event type and the lifecycle states that matter
//   • editor-owned content is read-only here and links to its editor section (none when locked)
//   • retained editors (pass capacities, gallery, custom-event sponsors) save ONLY their own fields
//   • EventCapacityManager and EventActionsPanel are reused, not re-implemented
//   • gallery saves keep uploaded images' stored metadata (shared mapper, also used by rollback)
//   • venue fields are attendee-impactful only for the venue type that uses them
//   • a partial stored fundraising campaign no longer crashes the step
//   • a versioned draft refuses a version-less save; Save Changes conflicts resync the session

import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { renderToStaticMarkup } from 'react-dom/server'
import { createElement } from 'react'

vi.mock('next/navigation', () => ({ usePathname: () => '/x', useRouter: () => ({ push: () => {}, refresh: () => {} }) }))
vi.mock('@/components/dashboard/EventCapacityManager', () => ({ EventCapacityManager: () => createElement('div', { 'data-testid': 'capacity-manager' }) }))

import SettingsTab from '@/app/(dashboard)/dashboard/events/[eventId]/tabs/SettingsTab'
import { buildEventEditUpdate } from '@/lib/events/editing/applyEdit'
import { relevantImpactfulFields } from '@/lib/events/editing/fieldClassification'
import { describeLiveContentChange } from '@/lib/events/editing/liveContentHistory'
import { normalizeLinkedCampaignDraft, makeBlankLinkedCampaignDraft } from '@/lib/campaigns/linkedCampaignConfig'
import type { EventDetailResponse } from '@/app/api/organizer/events/[eventId]/route'
import type { EventLifecycleStatus } from '@/types/events'

type Rec = Record<string, unknown>
const read  = (p: string) => readFileSync(resolve(process.cwd(), p), 'utf8')
const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
const SETTINGS = 'app/(dashboard)/dashboard/events/[eventId]/tabs/SettingsTab.tsx'

const people = { speakers: [], trainers: [], artists: [], judges: [], guestSpeakers: [] }
function ev(over: Partial<EventDetailResponse> = {}): EventDetailResponse {
  return {
    draftId: 'evt1', status: 'published', lifecycleStatus: 'published', name: 'QA Event', tagline: 'Tag', shortDesc: 'Short', fullDesc: 'Full',
    slug: 'qa-event', startDate: '2099-03-14', startTime: '10:00', endDate: '2099-03-14', endTime: '18:00', timezone: 'Asia/Kolkata',
    bannerUrl: null, logoUrl: null, eventType: 'conference', eventSubtype: 'business', campaignType: null, visibility: 'public',
    venueType: 'physical', venueName: 'Hall', venueCity: 'Chennai', venueAddress: '1 Road', onlinePlatform: null, onlineMeetingUrl: null,
    totalCapacity: 100, enforcedCapacity: 100, totalRegistrations: 0, checkedInCount: 0, confirmedRevenuePaise: 0, isFreeEvent: true,
    passes: [{ id: 'p1', name: 'General', description: null, price: 0, capacity: 100, unlimited: false, sold: 0 }],
    publishedAt: '2099-01-01T00:00:00.000Z', updatedAt: '2099-01-01T00:00:00.000Z',
    organizerName: 'Org', organizerEmail: 'o@example.invalid', organizerPhone: null, organizerWebsite: null,
    speakers: [], sponsors: [{ id: 'c1', name: 'Canon', logoUrl: '', website: '', tier: 'gold', order: 0 }], sponsorsSource: 'canonical', people,
    galleryImages: ['https://img.example/a.jpg'], applications: null, metaTitle: 'Meta', metaDescription: null, keywords: [],
    registrationRules: null, pricing: null, linkedCampaignSlug: null, donationTotalPaise: 0, donorCount: 0,
    ...over,
  } as unknown as EventDetailResponse
}
const render = (e: EventDetailResponse) =>
  renderToStaticMarkup(createElement(SettingsTab, { event: e, eventId: e.draftId, token: 't', onSuccess: () => {} }))
const has = (html: string, testId: string) => html.includes(`data-testid="${testId}"`)
const hrefOf = (html: string, testId: string) => {
  const tag = html.match(new RegExp(`<a[^>]*data-testid="${testId}"[^>]*>`))?.[0]
  return tag?.match(/href="([^"]+)"/)?.[1]?.replace(/&amp;/g, '&') ?? null
}

const TYPES: { label: string; eventType: string; eventSubtype: string | null; campaignType?: string }[] = [
  { label: 'Conference', eventType: 'conference', eventSubtype: 'business' },
  { label: 'Rotary', eventType: 'conference', eventSubtype: 'rotary' },
  { label: 'Corporate', eventType: 'conference', eventSubtype: 'corporate' },
  { label: 'Workshop', eventType: 'workshop', eventSubtype: null },
  { label: 'Cultural', eventType: 'cultural', eventSubtype: null },
  { label: 'Awards', eventType: 'awards', eventSubtype: null },
  { label: 'Corporate meetup', eventType: 'meetup', eventSubtype: 'corporate' },
  { label: 'Sports', eventType: 'sports', eventSubtype: 'cycling' },
  { label: 'Marathon', eventType: 'sports', eventSubtype: 'marathon' },
  { label: 'Exhibition', eventType: 'exhibition', eventSubtype: null },
  { label: 'Fundraising', eventType: 'fundraising', eventSubtype: null, campaignType: 'event_plus_donation' },
  { label: 'Custom', eventType: 'custom', eventSubtype: null },
]

// ═══ 1 · Structure, ownership and links, for every type ════════════════════════

describe('Settings structure for every event type', () => {
  for (const t of TYPES) {
    it(`${t.label}: A–E sections, editor-owned content read-only with editor links, reused panels`, () => {
      const html = render(ev({ eventType: t.eventType, eventSubtype: t.eventSubtype, campaignType: t.campaignType ?? null }))
      for (const id of ['settings-status', 'settings-managed-details', 'settings-managed-schedule', 'settings-managed-organizer',
        'capacity-manager', 'settings-passes', 'settings-content', 'settings-agenda', 'settings-services', 'settings-actions']) {
        expect(has(html, id), `${t.label}: ${id}`).toBe(true)
      }
      expect(hrefOf(html, 'settings-edit-details')).toBe('/dashboard/events/new/visibility?draftId=evt1&section=details')
      expect(hrefOf(html, 'settings-edit-schedule')).toBe('/dashboard/events/new/visibility?draftId=evt1&section=schedule')
      expect(hrefOf(html, 'settings-edit-organizer')).toBe('/dashboard/events/new/visibility?draftId=evt1&section=organizer')
      expect(hrefOf(html, 'settings-edit-passes')).toBe('/dashboard/events/new/visibility?draftId=evt1&section=passes')
      expect(hrefOf(html, 'settings-edit-services')).toBe('/dashboard/events/new/visibility?draftId=evt1&section=license')
      // Sponsors: edited HERE only when the editor has no sponsor list (custom); otherwise linked to it.
      if (t.eventType === 'custom') {
        expect(has(html, 'settings-sponsors-here')).toBe(true)
        expect(has(html, 'settings-sponsors-managed')).toBe(false)
      } else {
        expect(has(html, 'settings-sponsors-managed')).toBe(true)
        expect(hrefOf(html, 'settings-edit-sponsors')).toBe('/dashboard/events/new/visibility?draftId=evt1&section=event-specific')
      }
      expect(has(html, 'settings-fundraising')).toBe(t.campaignType === 'event_plus_donation')
      if (t.campaignType) expect(hrefOf(html, 'settings-edit-fundraising')).toBe('/dashboard/events/new/visibility?draftId=evt1&section=fundraising')
      // No editor-owned INPUT is rendered (view mode has no inputs at all).
      expect(html).not.toMatch(/<input|<textarea|<select/)
    })
  }
})

describe('lifecycle', () => {
  const cases: [EventLifecycleStatus, boolean][] = [
    ['draft', true], ['pending_review', true], ['changes_requested', true], ['published', true], ['registration_closed', true],
    ['completed', false], ['cancelled', false], ['archived', false],
  ]
  for (const [ls, editable] of cases) {
    it(`${ls}: retained editors and editor links ${editable ? 'offered' : 'withheld'}`, () => {
      const html = render(ev({ lifecycleStatus: ls }))
      expect(has(html, 'settings-locked')).toBe(!editable)
      expect(has(html, 'settings-content-edit')).toBe(editable)
      expect(has(html, 'settings-passes-edit')).toBe(editable)
      expect(html.includes('/dashboard/events/new/visibility?draftId=evt1&amp;section=')).toBe(editable)
      expect(has(html, 'settings-actions')).toBe(true)   // lifecycle actions decide for themselves
    })
  }
  it('moderation is shown as moderation (the reviewer’s request), separate from configuration', () => {
    const html = render(ev({ lifecycleStatus: 'changes_requested', reviewStatus: 'changes_requested', changesComment: 'Add the venue map' }))
    expect(html).toContain('Reviewer&#x27;s request')
    expect(html).toContain('Add the venue map')
    expect(html).toContain('Changes requested')
  })
  it('the actions panel is the SAME component as the header (flat mode), with no lifecycle logic here', () => {
    const src = strip(read(SETTINGS))
    expect(src).toContain("import EventActionsPanel from '../EventActionsPanel'")
    expect(src).toContain('<EventActionsPanel event={event} token={token} onSuccess={onSuccess} mode="flat" />')
    expect(src).not.toMatch(/\/status['"`]|\/archive|\/cancel['"`]|callAction\(/)
  })
  it('EventCapacityManager keeps its contract (enforced capacity, editable only when unlocked)', () => {
    const src = strip(read(SETTINGS))
    expect(src).toContain('currentCapacity={event.enforcedCapacity}')
    expect(src).toContain('editable={isEditable}')
  })
})

// ═══ 2 · One writer per field ═════════════════════════════════════════════════

describe('Settings writes only what it owns', () => {
  const src = strip(read(SETTINGS))
  it('never sends an editor-owned field (name, schedule, venue, organizer, SEO, media, people)', () => {
    for (const k of ['name', 'tagline', 'shortDesc', 'fullDesc', 'bannerUrl', 'logoUrl', 'startDate', 'startTime', 'endDate', 'endTime', 'timezone',
      'venueType', 'venueName', 'venueCity', 'venueAddress', 'onlinePlatform', 'onlineMeetingUrl',
      'organizerName', 'organizerEmail', 'organizerPhone', 'organizerWebsite', 'metaTitle', 'metaDescription', 'keywords', 'speakers']) {
      expect(src, k).not.toContain(`payload.${k} `)
      expect(src, k).not.toContain(`payload.${k}=`)
    }
  })
  it('the retained editors save through the ONE existing route, each only its own fields', () => {
    expect(src.match(/fetch\(/g)).toHaveLength(1)
    expect(src).toContain('fetch(`/api/organizer/events/${eventId}/edit`')
    expect(src).toContain("if (sponsorsEditableHere && JSON.stringify(sponsors) !== JSON.stringify(event.sponsors)) payload.sponsors = sponsors")
    expect(src).toContain('if (JSON.stringify(gallery) !== JSON.stringify(event.galleryImages)) payload.galleryImages = gallery')
    expect(src).toContain('if (capChanges.length > 0) payload.passCapacityUpdates = capChanges')
    expect(src).toContain('const sponsorsEditableHere = eventSpecificTabTitle(event) === null')
  })
})

// ═══ 3 · Gallery saves keep uploaded images' metadata ══════════════════════════

describe('gallery saves through the shared mapper keep stored assets', () => {
  const stored = [
    { source: 'url', value: 'https://storage.googleapis.com/b/up1.jpg', origin: 'upload', originalFileName: 'stage.jpg' },
    { source: 'url', value: 'https://img.example/link.jpg', originalFileName: '' },
  ]
  const draft = { eventDetails: { media: { galleryImages: stored } } }
  it('an existing image keeps its stored asset; a new URL gets the URL shape; a removed one is gone', () => {
    const { updates } = buildEventEditUpdate({ galleryImages: ['https://img.example/new.jpg', 'https://storage.googleapis.com/b/up1.jpg'] }, draft, {})
    expect(updates['eventDetails.media.galleryImages']).toEqual([
      { source: 'url', value: 'https://img.example/new.jpg', originalFileName: '' },
      stored[0],
    ])
  })
  it('a rollback replaying the same URL list restores the uploads’ metadata too', () => {
    const { updates } = buildEventEditUpdate({ galleryImages: stored.map(s => s.value) }, draft, {})
    expect(updates['eventDetails.media.galleryImages']).toEqual(stored)
  })
})

// ═══ 4 · Venue relevance (false venue-change notifications) ═══════════════════

describe('venue fields are attendee-impactful only for the venue type that uses them', () => {
  it('pure rule', () => {
    expect(relevantImpactfulFields(['onlinePlatform', 'startDate'], ['physical', 'physical'])).toEqual(['startDate'])
    expect(relevantImpactfulFields(['onlinePlatform'], ['online', 'online'])).toEqual(['onlinePlatform'])
    expect(relevantImpactfulFields(['onlinePlatform', 'venueName'], ['hybrid', 'hybrid'])).toEqual(['onlinePlatform', 'venueName'])
    expect(relevantImpactfulFields(['venueName', 'venueType'], ['online', 'online'])).toEqual(['venueType'])
    expect(relevantImpactfulFields(['onlinePlatform', 'venueType'], ['physical', 'online'])).toEqual(['onlinePlatform', 'venueType'])
  })
  it('the editor’s default online platform on an in-person event is NOT an attendee change', () => {
    const base = { eventDetails: { info: { name: 'E' }, schedule: {}, venue: { type: 'physical', physical: { name: 'Hall' }, online: {} } } }
    const next = { eventDetails: { ...base.eventDetails, venue: { type: 'physical', physical: { name: 'Hall' }, online: { platform: 'zoom' } } } }
    const c = describeLiveContentChange(base, next)
    expect(c.changedFields).toEqual(['onlinePlatform'])     // still RECORDED in history
    expect(c.impactfulFields).toEqual([])                    // but not an attendee notification
  })
  it('a real online-platform change on an online event still is', () => {
    const base = { eventDetails: { venue: { type: 'online', online: { platform: 'zoom' } } } }
    const c = describeLiveContentChange(base, { eventDetails: { venue: { type: 'online', online: { platform: 'google_meet' } } } })
    expect(c.impactfulFields).toEqual(['onlinePlatform'])
  })
  it('save-changes uses the filtered set for the response AND the change log', () => {
    const src = strip(read('app/api/organizer/events/[eventId]/save-changes/route.ts'))
    expect(src).toContain('impactful = relevantImpactfulFields(sync.changed,')
    expect(src).toContain('notificationRequired: (change?.impactfulFields ?? []).length > 0,')
  })
})

// ═══ 5 · Fundraising step input ═══════════════════════════════════════════════

describe('a stored linked campaign is normalised before the Fundraising step reads it', () => {
  it('a partial object (the QA crash: no taxConfig) gets the missing groups; stored values win', () => {
    const n = normalizeLinkedCampaignDraft({ goalAmount: 1000, title: 'Gala fund', story: 'Ours', goal: { targetAmountRupees: 50000 } })
    expect(n.taxConfig.enabled).toBe(false)
    expect(n.story).toBe('Ours')
    expect(n.goal).toMatchObject({ targetAmountRupees: 50000, endDate: '', allowOverFunding: true })
    expect(n.donationSettings).toEqual(makeBlankLinkedCampaignDraft().donationSettings)
    expect((n as unknown as Rec).title).toBe('Gala fund')          // unknown stored keys are kept, not dropped
  })
  it('a complete stored campaign is returned as stored; non-objects give the blank draft', () => {
    const full = makeBlankLinkedCampaignDraft(); full.story = 'x'.repeat(120); full.taxConfig.enabled = true
    expect(normalizeLinkedCampaignDraft(full)).toEqual(full)
    expect(normalizeLinkedCampaignDraft('nope')).toEqual(makeBlankLinkedCampaignDraft())
  })
  it('the step uses it (and still starts blank when nothing is stored)', () => {
    const step = strip(read('components/wizard/LinkedCampaignStep.tsx'))
    expect(step).toContain('raw == null ? makeBlankLinkedCampaignDraft() : normalizeLinkedCampaignDraft(raw)')
  })
})

// ═══ 6 · Phase 4 risks ═════════════════════════════════════════════════════════

describe('Phase 4 risks closed here', () => {
  it('the draft save requires the version once the draft has one (older editor tabs are refused, 428)', () => {
    const route = strip(read('app/api/organizer/drafts/[draftId]/route.ts'))
    const txn = route.slice(route.indexOf('const result = await adminDb.runTransaction'))
    expect(txn.indexOf('if (baseVersion === null && serverVersion !== null) return { versionRequired: true as const }'))
      .toBeLessThan(txn.indexOf('txn.update(ref'))
    expect(route).toContain('{ status: 428 }')
  })
  it('a Save Changes conflict resyncs the session instead of only asking for a reload', () => {
    const hook = strip(read('lib/hooks/useDraft.ts'))
    const fn = hook.slice(hook.indexOf('const syncWithServer = useCallback'))
    expect(fn).toContain('conflictRef.current = true')               // unsaved edits → the version prompt
    expect(fn).toContain("return 'reloaded'")                         // nothing unsaved → adopt the latest
    const page = strip(read('app/(dashboard)/dashboard/events/new/page.tsx'))
    expect(page).toContain('const outcome = await onDraftConflict?.()')
    expect(page).toContain('onDraftConflict={handleDraftConflict}')
  })
})
