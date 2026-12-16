// RD-VIS-F2 over the emulator: real Timestamps, real orderBy/startAfter cursors. Run in a PRIVATE namespace
// (GCLOUD_PROJECT=demo-registerdesk-private-*): the listing reads the whole `events` collection.
import { describe, it, expect, beforeAll } from 'vitest'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 120_000
const TODAY = '2026-12-09'

describeEmu('listUpcomingPublicEvents over the emulator', () => {
  let adminDb: import('firebase-admin/firestore').Firestore
  let pe: typeof import('@/lib/firebase/firestore/publicEvents')

  let n = 0
  async function ev(slug: string, over: Record<string, unknown> = {}, start = '2099-03-01') {
    n++
    const { Timestamp } = await import('firebase-admin/firestore')
    await adminDb.doc(`events/${slug}`).set({
      slug, uid: 'org-f2', draftId: `d-${slug}`, lifecycleStatus: 'published', visibility: 'public',
      publishedAt: Timestamp.fromMillis(Date.UTC(2026, 0, 1) + n * 60_000),
      eventDetails: { info: { name: `Event ${slug}` }, schedule: { startDate: start, endDate: start, timezone: 'Asia/Kolkata' } },
      pricing: { eventType: 'free', passes: [] },
      ...over,
    })
  }

  beforeAll(async () => {
    expect(process.env.GCLOUD_PROJECT ?? '').toMatch(/^demo-/)
    ;({ adminDb } = await import('@/lib/firebase/admin'))
    pe = await import('@/lib/firebase/firestore/publicEvents')
    const existing = await adminDb.collection('events').limit(1).get()
    expect(existing.empty, 'run in an empty private namespace').toBe(true)

    await ev('approved-public')                                   // oldest eligible
    await ev('draft', { lifecycleStatus: 'draft' })
    await ev('archived', { lifecycleStatus: 'archived' })
    await ev('archivedAt', { archivedAt: new Date() })
    await ev('taken-down', { moderationStatus: 'taken_down' })
    for (let i = 0; i < 60; i++) await ev(`ended-${i}`, {}, '2020-01-01')
    for (let i = 0; i < 60; i++) await ev(`private-${i}`, { visibility: 'private' })
    await ev('newest-public')
  }, T)

  it('finds both eligible events past 120 newer non-listable ones, in publishedAt-desc order', async () => {
    const out = await pe.listUpcomingPublicEvents({ take: 24, today: TODAY })
    expect(out.map(e => e.slug)).toEqual(['newest-public', 'approved-public'])
    // The pre-fix homepage pool (first 24 published) could only see the newest one.
    const hero = await pe.listPublishedEvents({ limit: 24, withStats: false })
    expect(hero.events.map(e => e.slug)).toEqual(['newest-public'])
  }, T)

  it('/events still lists the eligible public events', async () => {
    const idx = await pe.listPublicEventIndex({ today: TODAY })
    expect(idx.upcoming.map(e => e.slug).sort()).toEqual(['approved-public', 'newest-public'])
  }, T)

  it('take: 1 stops at the first eligible event', async () => {
    expect((await pe.listUpcomingPublicEvents({ take: 1, today: TODAY })).map(e => e.slug)).toEqual(['newest-public'])
  }, T)
})
