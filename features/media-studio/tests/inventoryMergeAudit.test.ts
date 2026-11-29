// RD-STORAGE-05 Phase 2C.2.1 — adversarial audit: can the merge (or the engine feeding it) ever report
// an incomplete or partially covered inventory as complete? Every test asserts the CORRECT outcome.

import { afterEach, describe, expect, it } from 'vitest'
import { mergeUnverifiedReportsForTests, type MergeInput } from '@/features/media-studio/inventory/reportMerge'
import { createIsolatedInventoryReader } from '@/features/media-studio/inventory/isolatedInventoryReader'
import { reconcilePublicMedia, type ReconcileReport } from '@/features/media-studio/reconciliation/publicMediaReconciliation'
import { PLAN_LABEL_READY, planBackfillFromUnverifiedReport, validateReconcileReport } from '@/features/media-studio/reconciliation/backfillPlanner'
import { StorageError } from '@/features/platform-storage/types/errors'
import type { FakeFirestoreRest } from './helpers/fakeFirestoreRest'
import { harness, tamper } from './helpers/inventoryHarness'
import { simpleEvents, type EventSpec } from './helpers/inventoryWorld'

const servers: FakeFirestoreRest[] = []
afterEach(async () => { while (servers.length) await servers.pop()!.close() })
const register = (s: FakeFirestoreRest) => { servers.push(s) }

/** 7 events, 3 per segment → s001 (start→g03), s002 (g03→g06), s003 (g06→end). Events 2 and 4 need copies. */
const SEVEN = (): EventSpec[] => simpleEvents(7).map((e, i) => (i === 1 || i === 3 ? { ...e, assets: [{ publish: [], confirm: [] }] } : e))
async function sevenSegments(opts: Partial<Parameters<typeof harness>[1]> = {}, events: EventSpec[] = SEVEN(), l = { maxEvents: 3 }) {
  const h = await harness(events, { register, ...opts })
  const cp = await h.run(l)
  return { h, cp, s: h.segments(cp) }
}
const merged = (inputs: MergeInput[]) => {
  const m = mergeUnverifiedReportsForTests(inputs)
  if (!m.ok) throw new Error(`unexpected refusal: ${m.errors.join('; ')}`)
  return m.report
}
const refused = (inputs: MergeInput[]) => {
  const m = mergeUnverifiedReportsForTests(inputs)
  return m.ok ? `ACCEPTED (completed=${m.report.completed})` : m.errors.join('\n')
}
const reasons = (r: ReconcileReport) => r.incomplete.map(i => i.reason).join('\n')

// ═══ positive control ═════════════════════════════════════════════════════════

describe('2C.2.1 · positive control', () => {
  it('a genuinely complete multi-segment scan merges as complete, in any input order, and plans READY', async () => {
    const { s, cp } = await sevenSegments()
    expect(cp.state).toBe('covered')
    expect(s.map(x => (x.raw as ReconcileReport).coverage)).toEqual([
      { startGalleryCursor: null, nextGalleryCursor: 'g03', listingExhausted: false },
      { startGalleryCursor: 'g03', nextGalleryCursor: 'g06', listingExhausted: false },
      { startGalleryCursor: 'g06', nextGalleryCursor: null, listingExhausted: true },
    ])
    for (const order of [[0, 1, 2], [2, 0, 1], [1, 2, 0]]) {
      const r = merged(order.map(i => s[i]))
      expect(r.completed).toBe(true)
      expect(r.incomplete).toEqual([])
      expect(r.counts.events).toBe(7)
      expect(r.merge.resolvedBoundaries.map(b => b.resumeGalleryCursor)).toEqual(['g03', 'g06'])
    }
    const plan = planBackfillFromUnverifiedReport(merged(s))
    expect(plan.label).toBe(PLAN_LABEL_READY)
    expect(plan.counts.byClass.COPY_REQUIRED).toBe(4)
  })
})

// ═══ 1–2. identity and cursor continuity ══════════════════════════════════════

describe('2C.2.1 · segment identity', () => {
  it('segments from different scan ids are refused (even with identical environment and cursors)', async () => {
    const h = await harness(SEVEN(), { register })
    const a = h.segments(await h.run({ maxEvents: 3 }))
    const b = h.segments(await h.run({ maxEvents: 3 }))                  // a second, independent scan
    expect(refused([a[0], b[1], b[2]])).toMatch(/different scan/)
  })

  it('segments from different projects are refused', async () => {
    const { s } = await sevenSegments()
    const { s: other } = await sevenSegments({ project: 'demo-rdinv-other' })
    const relabel = other.map((x, i) => tamper(x, r => { r.scanId = (s[i].raw as ReconcileReport).scanId }))  // even with matching scan ids
    expect(refused([s[0], relabel[1], relabel[2]])).toMatch(/projectId differs/)
  })

  it('segments with a different storage identity (same bucket names, different contents) are refused', async () => {
    const { s } = await sevenSegments()
    const events = SEVEN(); events[4].assets = [{ publish: ['medium'], confirm: [] }]              // different storage contents
    const { s: other } = await sevenSegments({}, events)
    // align everything else (scan id, emulator host) so ONLY the storage contents differ
    const base = s[0].raw as ReconcileReport
    const relabel = other.map((x, i) => tamper(x, r => { r.scanId = (s[i].raw as ReconcileReport).scanId; r.environment.firestoreEmulatorHost = base.environment.firestoreEmulatorHost }))
    const out = refused([s[0], relabel[1], relabel[2]])
    expect(out).toMatch(/storageIdentity differs/)
    expect(out).not.toMatch(/firestoreEmulatorHost|projectId|privateBucket|publicBucket/)
  })

  it('segments with a different inventory scope are refused; a single-event report is not an inventory', async () => {
    const { h, s } = await sevenSegments()
    const reader = createIsolatedInventoryReader({ firestore: h.firestore, store: h.store, identity: { projectId: h.identity.projectId, firestoreEmulatorHost: h.server.hostPort } })
    const eventScan = await reconcilePublicMedia(reader, { scope: { kind: 'event', eventSlug: 'race-02-Ab12Cd' }, maxEvents: 3 })
    const ev: MergeInput = { label: 'event-scope', sha256: 'x', raw: JSON.parse(JSON.stringify(eventScan)) }
    expect(refused([s[0], ev])).toMatch(/scope "all"/)
    expect(refused([ev])).toMatch(/scope "all"/)
    expect(refused([s[0], tamper(s[1], r => { r.scope = { kind: 'all', galleryCursor: 'g02' } }), s[2]])).toMatch(/inconsistent coverage/)
  })
})

describe('2C.2.1 · cursor continuity', () => {
  it('a missing middle segment → incomplete (gap)', async () => {
    const { s } = await sevenSegments()
    const r = merged([s[0], s[2]])
    expect(r.completed).toBe(false)
    expect(reasons(r)).toMatch(/coverage gap/)
    expect(reasons(r)).toMatch(/segment 2 is missing/)
  })

  it('a missing final segment → incomplete', async () => {
    const { s } = await sevenSegments()
    const r = merged([s[0], s[1]])
    expect(r.completed).toBe(false)
    expect(reasons(r)).toMatch(/not walked to its end/)
  })

  it('a missing first segment → incomplete', async () => {
    const { s } = await sevenSegments()
    const r = merged([s[1], s[2]])
    expect(r.completed).toBe(false)
    expect(reasons(r)).toMatch(/coverage starts after gallery g03/)
  })

  it('duplicate segment input is refused', async () => {
    const { s } = await sevenSegments()
    expect(refused([s[0], s[1], { ...s[1], label: 'again' }, s[2]])).toMatch(/same window|duplicate/)
  })

  it('out-of-order segments: numbering that disagrees with the cursor chain is refused', async () => {
    const { s } = await sevenSegments()
    const id = (i: number) => (s[i].raw as ReconcileReport).scanId
    expect(refused([s[0], tamper(s[1], r => { r.scanId = id(2) }), tamper(s[2], r => { r.scanId = id(1) })])).toMatch(/order disagrees/)
  })

  it('a modified next cursor is refused when it contradicts the recorded boundary', async () => {
    const { s } = await sevenSegments()
    expect(refused([tamper(s[0], r => { r.coverage.nextGalleryCursor = 'g05' }), s[1], s[2]])).toMatch(/inconsistent coverage/)
  })

  it('FORGERY: dropping a segment and re-pointing the cursors still cannot yield complete (segment numbering)', async () => {
    const { s } = await sevenSegments()
    // drop s002 (events 4–6) and rewrite s001 so its boundary points straight at s003's start
    const forged = tamper(s[0], r => {
      r.coverage.nextGalleryCursor = 'g06'
      for (const i of r.incomplete) if ('resumeGalleryCursor' in i) i.resumeGalleryCursor = 'g06'
    })
    const r = merged([forged, s[2]])
    expect(r.completed).toBe(false)
    expect(reasons(r)).toMatch(/segment 2 is missing/)
    expect(r.counts.events).toBe(4)
  })
})

// ═══ 3. final completion proof ════════════════════════════════════════════════

describe('2C.2.1 · completion needs explicit end-of-scan evidence', () => {
  it('a report that claims completion without listingExhausted is refused', async () => {
    const { s } = await sevenSegments()
    expect(refused([s[0], s[1], tamper(s[2], r => { r.coverage.listingExhausted = false })])).toMatch(/inconsistent coverage/)
    expect(refused([s[0], s[1], tamper(s[2], r => { r.coverage.nextGalleryCursor = 'g09' })])).toMatch(/inconsistent coverage/)
    expect(refused([tamper(s[0], r => { r.incomplete = []; r.completed = true }), s[1], s[2]])).toMatch(/inconsistent coverage/)
    expect(refused([s[0], s[1], tamper(s[2], r => { delete r.coverage })])).toMatch(/no coverage record/)
  })

  it('a segment with an empty result but incomplete status (first gallery page failed) is incomplete; claiming otherwise is refused', async () => {
    const h = await harness(SEVEN(), { register, failFirestore: (u, b) => (u.endsWith(':runQuery') && b.includes('"mediaGalleries"') ? new Response('{}', { status: 503 }) : null) })
    const cp = await h.run({ maxEvents: 3 })
    const [seg] = h.segments(cp)
    expect((seg.raw as ReconcileReport).events).toHaveLength(0)
    expect(merged([seg]).completed).toBe(false)
    expect(refused([tamper(seg, r => { r.incomplete = []; r.completed = true })])).toMatch(/inconsistent coverage/)
  })

  it('final segment with an asset cap → incomplete', async () => {
    const events = SEVEN(); events[6].assets = [{}, {}, {}]
    const { s } = await sevenSegments({}, events, { maxEvents: 3, maxAssetsPerEvent: 2 } as never)
    const r = merged(s)
    expect(r.completed).toBe(false)
    expect(r.incomplete).toEqual([{ reason: 'asset limit reached (2)', eventSlug: 'race-07-Ab12Cd' }])
  })

  it('final segment with public listing truncation → incomplete', async () => {
    const events = SEVEN(); events[6].assets = [{ publish: ['medium'] }, { publish: ['medium'] }, { publish: ['medium'] }]
    const { s } = await sevenSegments({}, events, { maxEvents: 3, pageSize: 2, maxPublicListPages: 1 } as never)
    const r = merged(s)
    expect(r.completed).toBe(false)
    expect(reasons(r)).toMatch(/public listing truncated at 1 pages/)
  })

  it('final segment with an unreadable event record → incomplete', async () => {
    const { s } = await sevenSegments({ failFirestore: u => (u.includes('/events/race-07-Ab12Cd') ? new Response('{}', { status: 503 }) : null) })
    const r = merged(s)
    expect(r.completed).toBe(false)
    expect(r.incomplete).toEqual(expect.arrayContaining([expect.objectContaining({ reason: 'event record unreadable', eventSlug: 'race-07-Ab12Cd' })]))
  })
})

// ═══ 4. incompleteness propagation (conditions in the MIDDLE segment) ═════════

describe('2C.2.1 · independent incompleteness survives merging', () => {
  const failingQuery = (needle: string) => (u: string, b: string) => (u.endsWith(':runQuery') && b.includes(needle) && b.includes('startAt') ? new Response('{}', { status: 503 }) : null)

  it('incomplete event pagination (asset page 2 fails) → incomplete', async () => {
    const events = SEVEN(); events[4].assets = [{}, {}]
    const { s } = await sevenSegments({ failFirestore: failingQuery('"ev05"') }, events, { maxEvents: 3, pageSize: 1 } as never)
    const r = merged(s)
    expect(r.completed).toBe(false)
    expect(r.incomplete).toEqual(expect.arrayContaining([expect.objectContaining({ eventSlug: 'race-05-Ab12Cd', reason: expect.stringMatching(/asset listing failed/) })]))
  })

  it('a failed public listing → incomplete (as a truncated one already is)', async () => {
    const { s } = await sevenSegments({ failStorage: (op, side, key) => { if (op === 'list' && side === 'public' && key.includes('race-05')) throw new StorageError('FORBIDDEN', 'denied') } })
    const r = merged(s)
    expect(r.completed).toBe(false)
    expect(r.incomplete).toEqual(expect.arrayContaining([expect.objectContaining({ eventSlug: 'race-05-Ab12Cd', reason: 'public listing failed' })]))
  })

  it('unknown eligibility (settings unreadable) → incomplete', async () => {
    const { s } = await sevenSegments({ failFirestore: u => (u.includes('/mediaSettings/org05') ? new Response('{}', { status: 503 }) : null) })
    const r = merged(s)
    expect(r.completed).toBe(false)
    expect(r.incomplete).toEqual(expect.arrayContaining([expect.objectContaining({ eventSlug: 'race-05-Ab12Cd', reason: 'event eligibility unreadable' })]))
  })

  it('a gallery without an event id, or an event without an owner, is never skipped silently', async () => {
    const h = await harness(SEVEN(), { register })
    h.server.data.mediaGalleries.g04a = { galleryId: 'g04a', organizerUid: 'org04' }
    h.server.data.mediaGalleries.g05.organizerUid = ''
    const r = merged(h.segments(await h.run({ maxEvents: 3 })))
    expect(r.completed).toBe(false)
    expect(reasons(r)).toMatch(/gallery g04a has no event id/)
    expect(r.incomplete).toEqual(expect.arrayContaining([expect.objectContaining({ eventSlug: 'race-05-Ab12Cd', reason: expect.stringMatching(/media records not listed/) })]))
  })

  it('a ready photo with no rendition path is recorded, never silently skipped', async () => {
    const h = await harness(SEVEN(), { register })
    delete (h.server.data.mediaAssets['ev05-a1'].renditions as Record<string, unknown>).medium
    const r = merged(h.segments(await h.run({ maxEvents: 3 })))
    const e = r.inventory.find(x => x.assetId === 'ev05-a1' && x.rendition === 'medium')
    expect(e).toMatchObject({ keyValid: false, findings: ['INVALID_RENDITION_KEY'] })
    expect(planBackfillFromUnverifiedReport(r).items.find(i => i.assetId === 'ev05-a1' && i.rendition === 'medium')?.class).toBe('INVESTIGATION_REQUIRED')
  })

  it('access denied, missing bucket and timeouts are preserved (errors, findings, entry states) and keep the plan NOT READY', async () => {
    const timeout = Object.assign(new Error('timed out'), { name: 'ReconcileTimeout' })
    const { s } = await sevenSegments({
      failStorage: (op, side, key) => {
        if (op === 'head' && side === 'private' && key.includes('race-04')) throw new StorageError('FORBIDDEN', 'access denied')
        if (op === 'list' && side === 'private' && key.includes('race-05')) throw new StorageError('BUCKET_NOT_FOUND', 'no bucket')
        if (op === 'head' && side === 'public' && key.includes('race-06')) throw timeout
      },
    })
    const r = merged(s)
    const inputs = s.map(x => x.raw as ReconcileReport)
    expect(r.errors.length).toBe(inputs.reduce((n, x) => n + x.errors.length, 0))
    expect(new Set(r.errors.map(e => e.cause))).toEqual(new Set(['ACCESS_DENIED', 'BUCKET_NOT_FOUND', 'TIMEOUT']))
    for (const [k, v] of Object.entries(r.byCode)) expect(v).toBe(inputs.reduce((n, x) => n + ((x.byCode as Record<string, number>)[k] ?? 0), 0))
    expect(r.inventory.filter(e => e.eventSlug === 'race-04-Ab12Cd').every(e => e.privateSource.state === 'indeterminate' && e.privateSource.cause === 'ACCESS_DENIED')).toBe(true)
    expect(r.inventory.filter(e => e.eventSlug === 'race-05-Ab12Cd').every(e => e.privateSource.state === 'indeterminate')).toBe(true)
    const plan = planBackfillFromUnverifiedReport(r)
    expect(plan.readiness).toBe('NOT_READY')
    expect(plan.counts.byClass.INVESTIGATION_REQUIRED).toBeGreaterThan(0)
  })

  it('an inventory cap → incomplete', async () => {
    const r = merged((await sevenSegments({}, SEVEN(), { maxEvents: 3, maxInventory: 3 } as never)).s)
    expect(r.completed).toBe(false)
    expect(r.inventoryTruncated).toBe(true)
  })

  it('the merged report stays valid for the 2B.2 planner (schema 1)', async () => {
    const r = merged((await sevenSegments()).s)
    expect(validateReconcileReport(JSON.parse(JSON.stringify(r))).ok).toBe(true)
    expect(r.schemaVersion).toBe(1)
  })
})
