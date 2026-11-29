// RD-STORAGE-09 · P2.3 WP-10 — independent count() completeness cross-check (execution plan §8 item 2, §10.1).
//
// A listing can be truncated yet still end `exhausted`. Once a Firestore extraction reaches `exhausted`, this
// stage asks an INDEPENDENT read-only COUNTING port for aggregate counts and compares them with the dataset:
//
//   • mediaGalleries (whole collection) ............................ must EQUAL the extracted gallery count
//   • mediaAssets per (organizer, event, status) for every extracted gallery pair — exactly the extraction's
//     own query scope ............................................... must EQUAL the extracted asset count
//   • mediaAssets per status, collection-wide ......................... HIGHER → a non-blocking COUNT_EXCEEDS_EXTRACTED
//                                                                       notice (assets outside the scope);
//                                                                       LOWER → blocking
//
// Every blocking outcome — a mismatch, a count failure, a missing counter, a counter whose identity differs from the
// source — becomes a NON-RESUMABLE incomplete entry, which the existing importer gate (isDatasetComplete) refuses.
// Nothing here can mark a dataset complete: it only ever ADDS incompleteness or a notice. The dataset schema is
// unchanged apart from the one notice code.
//
// The counting port is SEPARATE from FirestoreMetadataSource, whose read-only surface stays pinned to exactly
// identity / getDocument / queryPage (adapterConformance). Counts carry no document data. Per-pair counts need the
// RAW organizer uid, which the dataset never stores (keyed pseudonyms, RD-STORAGE-08): the stage re-lists the
// galleries through the existing, masked source and re-derives each pseudonym — a gallery whose re-derived pseudonym
// or presence differs from the dataset is itself a blocking mismatch. The raw uid stays in memory, never recorded.
// Only fake and emulator counters exist; a production counter is WP-1/WP-2 work and does not exist.

import { InventoryTripwireError } from '../inventoryGuards'
import { DOC_ID, SOURCE_FIELD_MASKS, type SanitizedDataset } from './datasetSchema'
import { assertAllowedPath, sourceCause, type FirestoreMetadataSource, type FirestoreSourceIdentity, type RawDoc } from './firestoreMetadataExtractor'

export const COUNT_STATUSES = ['ready', 'pending', 'deleted'] as const
export type CountStatus = typeof COUNT_STATUSES[number]

export interface CountQuery { collection: 'mediaGalleries' | 'mediaAssets'; equals: ReadonlyArray<readonly [string, string]> }

/** The read-only counting port. Exactly two members; anything else must trip (readOnlySurface in the implementations). */
export interface FirestoreCountSource {
  identity(): FirestoreSourceIdentity
  count(q: CountQuery): Promise<number>
}
export const FIRESTORE_COUNT_SURFACE = ['identity', 'count'] as const

const COUNT_FILTER_FIELDS: Record<CountQuery['collection'], readonly string[]> = {
  mediaGalleries: [],
  mediaAssets:    ['organizerUid', 'eventId', 'status'],
}

/** The count allow-list: the two collections, their allowed filter fields, safe values. A tripwire otherwise. */
export function assertAllowedCount(q: CountQuery): void {
  assertAllowedPath(q.collection)
  if (q.collection !== 'mediaGalleries' && q.collection !== 'mediaAssets') throw new InventoryTripwireError('only mediaGalleries and mediaAssets may be counted')
  const allowed = COUNT_FILTER_FIELDS[q.collection]
  const seen = new Set<string>()
  for (const [field, value] of q.equals) {
    if (!allowed.includes(field) || seen.has(field)) throw new InventoryTripwireError('count filter field is not on the allow-list')
    seen.add(field)
    if (typeof value !== 'string' || !DOC_ID.test(value)) throw new InventoryTripwireError('count filter value is not a safe identifier')
    if (field === 'status' && !(COUNT_STATUSES as readonly string[]).includes(value)) throw new InventoryTripwireError('count status is not on the allow-list')
  }
}

/** A count must be a non-negative safe integer; anything else is a (non-transient) failure. */
export function checkCount(n: unknown): number {
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) throw Object.assign(new Error('invalid count'), { code: 'INVALID_COUNT' })
  return n
}

/** The counter must read AS the source: same verified kind (and, for a real identity, same principal/project/database). */
export function counterIdentityMatches(source: FirestoreSourceIdentity, counter: FirestoreSourceIdentity | null | undefined): boolean {
  if (!counter || counter.verified !== true || counter.kind !== source.kind) return false
  if (source.kind === 'fake' || counter.kind === 'fake') return true
  return counter.principal === source.principal && counter.projectId === source.projectId && counter.databaseId === source.databaseId
}

export interface CrossCheckContext {
  d: SanitizedDataset
  source: FirestoreMetadataSource
  counter: FirestoreCountSource | undefined
  pseudo: (rawUid: string) => string
  /** One read with the extractor's per-call timeout and bounded transient retry (WP-8). Re-throws the final failure. */
  read: <X>(fn: () => Promise<X>) => Promise<X>
  addNotice: (status: CountStatus) => void
}

export interface CrossCheckSummary {
  ran: boolean
  outcome: 'matched' | 'mismatch' | 'failed' | 'no_counter' | 'identity_mismatch'
  countCalls: number
}

const blocked = (d: SanitizedDataset, reason: string) => { d.incomplete.push({ stage: 'firestore', reason: reason.slice(0, 200), resumable: false }) }

/** Runs the cross-check on an `exhausted` dataset. Never throws, except a tripwire (which aborts the extraction). */
export async function runCountCrossCheck(ctx: CrossCheckContext): Promise<CrossCheckSummary> {
  const { d, source, counter, pseudo, read } = ctx
  if (d.extraction.firestore.state !== 'exhausted') return { ran: false, outcome: 'failed', countCalls: 0 }
  if (!counter) { blocked(d, 'count cross-check unavailable: no counter was supplied'); return { ran: true, outcome: 'no_counter', countCalls: 0 } }
  let id: FirestoreSourceIdentity | null = null
  try { id = counter.identity() } catch (err) { if (err instanceof InventoryTripwireError) throw err }
  if (!counterIdentityMatches(source.identity(), id)) {
    blocked(d, 'count cross-check refused: the counter does not read as the extraction source')
    return { ran: true, outcome: 'identity_mismatch', countCalls: 0 }
  }

  let calls = 0
  let mismatch = false
  const count = async (q: CountQuery, where: string): Promise<number | null> => {
    assertAllowedCount(q)
    calls += 1
    try {
      return await read(async () => checkCount(await counter.count(q)))
    } catch (err) {
      if (err instanceof InventoryTripwireError) throw err
      d.errors.push({ stage: 'firestore', where: where.slice(0, 200), cause: sourceCause(err) })
      blocked(d, 'count cross-check failed: a count could not be read')
      return null
    }
  }
  const failed = (): CrossCheckSummary => ({ ran: true, outcome: 'failed', countCalls: calls })

  // 1. galleries: the whole collection must equal what was extracted
  const galleries = await count({ collection: 'mediaGalleries', equals: [] }, 'count:mediaGalleries')
  if (galleries === null) return failed()
  if (galleries !== d.records.galleries.length) {
    mismatch = true
    blocked(d, `count mismatch: mediaGalleries counted ${galleries}, extracted ${d.records.galleries.length}`)
  }

  // 2. re-derive each gallery's raw organizer (never recorded) to address the per-pair counts
  const rawOwnerOf = new Map<string, string>()
  const pageSize = d.limits.galleryPageSize
  const ceiling = d.records.galleries.length + pageSize
  let after: string | null = null
  for (;;) {
    let page: RawDoc[]
    try {
      assertAllowedPath('mediaGalleries')
      const cursor = after
      page = await read(() => source.queryPage({ collection: 'mediaGalleries', equals: [], startAfterId: cursor, limit: pageSize, mask: SOURCE_FIELD_MASKS.mediaGalleries }))
    } catch (err) {
      if (err instanceof InventoryTripwireError) throw err
      d.errors.push({ stage: 'firestore', where: 'count:mediaGalleries:listing', cause: sourceCause(err) })
      blocked(d, 'count cross-check failed: the gallery listing could not be re-read')
      return failed()
    }
    for (const g of page) {
      const owner = g.data.organizerUid
      if (typeof owner === 'string' && owner) rawOwnerOf.set(g.id, owner)
      else rawOwnerOf.set(g.id, '')
    }
    if (rawOwnerOf.size > ceiling) { mismatch = true; blocked(d, 'count mismatch: the gallery listing grew during the cross-check'); break }
    if (page.length < pageSize) break
    after = page[page.length - 1].id
  }
  const datasetIds = new Set(d.records.galleries.map(g => g.id))
  if (rawOwnerOf.size !== datasetIds.size || [...datasetIds].some(i => !rawOwnerOf.has(i))) {
    mismatch = true
    blocked(d, 'count mismatch: the gallery listing differs from the extracted galleries')
  }

  // 3. per (organizer, event, status): exactly the extraction's own query scope
  const pairs = new Map<string, { raw: string; pseudo: string; eventId: string }>()
  for (const g of d.records.galleries) {
    if (!g.organizerUid || !g.eventId) continue
    const raw = rawOwnerOf.get(g.id)
    if (!raw || pseudo(raw) !== g.organizerUid) {
      mismatch = true
      blocked(d, `count mismatch: gallery ${g.id} no longer matches its extracted organizer`)
      continue
    }
    pairs.set(`${g.organizerUid}/${g.eventId}`, { raw, pseudo: g.organizerUid, eventId: g.eventId })
  }
  for (const p of pairs.values()) {
    for (const status of COUNT_STATUSES) {
      const n = await count({ collection: 'mediaAssets', equals: [['organizerUid', p.raw], ['eventId', p.eventId], ['status', status]] }, `count:mediaAssets:<${p.eventId}:${status}>`)
      if (n === null) return failed()
      const m = d.records.mediaAssets.filter(a => a.organizerUid === p.pseudo && a.eventId === p.eventId && a.status === status).length
      if (n !== m) { mismatch = true; blocked(d, `count mismatch: assets of event ${p.eventId} (${status}): counted ${n}, extracted ${m}`) }
    }
  }

  // 4. collection-wide per status: higher = notice (outside the scope), lower = blocking
  for (const status of COUNT_STATUSES) {
    const n = await count({ collection: 'mediaAssets', equals: [['status', status]] }, `count:mediaAssets:<all:${status}>`)
    if (n === null) return failed()
    const m = d.records.mediaAssets.filter(a => a.status === status).length
    if (n > m) ctx.addNotice(status)
    else if (n < m) { mismatch = true; blocked(d, `count mismatch: mediaAssets (${status}) collection total ${n} is lower than extracted ${m}`) }
  }

  return { ran: true, outcome: mismatch ? 'mismatch' : 'matched', countCalls: calls }
}
