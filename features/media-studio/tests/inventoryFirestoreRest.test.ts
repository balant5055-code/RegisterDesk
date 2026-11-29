// P2.3 WP-1 — the Firestore REST source and counter, against an IN-PROCESS REST stub (no network, no emulator).
//
// The stub mimics Firestore's REST API over in-memory documents and HONOURS field masks (GET mask.fieldPaths and
// runQuery select) the way the server does; individual tests override responses to prove every refusal. Covered:
// production refusal before any request; the four request shapes and their allow-list; transport (no redirects,
// real cancelling timeouts, byte caps, sanitized errors, WP-8 classification, 401/403 never retried); response
// validation (names, order, page size, mask honoured); safe decoding (D-a inert marker → INVALID_FIELD_VALUE end to
// end); the shared conformance suite; WP-8 retry and WP-10 counting through the extractor; and equivalence with the
// in-memory fake source.

import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { InventoryTripwireError } from '@/features/media-studio/inventory/inventoryGuards'
import {
  AdapterNotApprovedError, PRODUCTION_FIRESTORE_ORIGIN, buildDatabaseMetadataRequestFor, buildGetDocumentRequest, buildGetDocumentRequestFor,
  buildRunAggregationQueryRequest, buildRunAggregationQueryRequestFor, buildRunQueryRequest, buildRunQueryRequestFor, buildDatabaseMetadataRequest,
  createProductionFirestoreCounter, createProductionFirestoreSource, type RestTarget,
} from '@/features/media-studio/inventory/extraction/production/firestoreProductionAdapter'
import { createProductionR2Source } from '@/features/media-studio/inventory/extraction/production/r2ProductionAdapter'
import {
  FirestoreRestError, REST_CLIENT_LIMITS, assertAllowedRestRequest, createFirestoreRestReaders, isTransientRestCode, type FirestoreRestOptions,
} from '@/features/media-studio/inventory/extraction/production/firestoreRestClient'
import {
  FirestoreDecodeError, REST_DECODE_LIMITS, assertFieldsWithinMask, decodeRestFields, decodeRestValue, isUnsupportedFirestoreValue, unsupportedFirestoreKind,
} from '@/features/media-studio/inventory/extraction/production/firestoreRestValues'
import { SOURCE_FIELD_MASKS, isDatasetComplete, validateDataset, type SanitizedDataset } from '@/features/media-studio/inventory/extraction/datasetSchema'
import { extractFirestoreMetadata, sourceCause, type FirestoreSourceIdentity } from '@/features/media-studio/inventory/extraction/firestoreMetadataExtractor'
import { isTransientSourceError } from '@/features/media-studio/inventory/extraction/transientRetry'
import { createFakeFirestoreCounter, createFakeFirestoreSource, type RawCollections } from '@/features/media-studio/inventory/extraction/fakeSources'
import { FAKE_SOURCE_TEST_PSEUDONYM_KEY } from '@/features/media-studio/inventory/extraction/pseudonym'
import { toRestFields } from '@/features/media-studio/inventory/extraction/emulatorSeeder'
import { defineFirestoreSourceConformance } from './helpers/adapterConformance'
import { CANARY, mainWorld } from './helpers/extractionWorld'

/* eslint-disable @typescript-eslint/no-explicit-any */
const HOST = '127.0.0.1:18999'
const PROJECT = 'demo-rdinv-test'
const ROOT = `http://${HOST}/v1/projects/${PROJECT}/databases/(default)`
const DOCS = `${ROOT}/documents`
const T = '2026-11-24T10:00:00.000000Z'
const FAKE_ID: FirestoreSourceIdentity = { kind: 'fake', verified: true, principal: null, projectId: PROJECT, testPseudonymKey: FAKE_SOURCE_TEST_PSEUDONYM_KEY }
const EMU = { kind: 'emulator' as const, hostPort: HOST, projectId: PROJECT }
const noSleep = { sleep: async () => {} }

// ─── the in-process REST stub ──────────────────────────────────────────────────

type Hooks = {
  fail?: (p: string) => Error | null
  hang?: (p: string) => boolean
  /** Raw REST `fields` to return for one document (must already respect the mask — or not, to prove the check). */
  raw?: (coll: string, id: string, masked: Record<string, unknown>) => Record<string, unknown> | undefined
  countAdjust?: (call: string, n: number) => number
  seen?: Array<{ method: string; url: string; init: RequestInit }>
}
const json = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })
const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v)

/** What a server field mask returns: only the masked paths (a nested path only through maps). */
function pick(doc: Record<string, unknown>, mask: readonly string[]): Record<string, unknown> {
  const out: Record<string, any> = {}
  for (const p of mask) {
    const segs = p.split('.')
    let src: any = doc
    let ok = true
    for (const s of segs.slice(0, -1)) { if (isObj(src) && s in src) src = src[s]; else { ok = false; break } }
    const last = segs[segs.length - 1]
    if (!ok || !isObj(src) || !(last in src)) continue
    let dst = out
    for (const s of segs.slice(0, -1)) dst = (dst[s] ??= {})
    dst[last] = JSON.parse(JSON.stringify(src[last]))
  }
  return out
}
const filtersOf = (where: any): Array<[string, string]> => !where ? [] : where.fieldFilter ? [[where.fieldFilter.field.fieldPath, where.fieldFilter.value.stringValue]] : where.compositeFilter.filters.map((f: any) => [f.fieldFilter.field.fieldPath, f.fieldFilter.value.stringValue])

function restStub(collections: RawCollections, h: Hooks = {}): typeof fetch {
  return (async (input: any, init: RequestInit = {}) => {
    const url = String(input)
    const method = String(init.method ?? 'GET')
    h.seen?.push({ method, url, init })
    const signal = init.signal as AbortSignal | undefined
    const hang = () => new Promise<Response>((_, rej) => { signal?.addEventListener('abort', () => rej(signal.reason), { once: true }) })
    const failed = (e: Error) => { const c = (e as any).code; const s = typeof c === 'number' ? c : 400; return json(s, { error: { code: s, message: `${e.message} ${url}`, status: 'FAILED' } }) }
    const docJson = (coll: string, id: string, mask: readonly string[]) => {
      const masked = toRestFields(pick(collections[coll][id], mask))
      return { name: `projects/${PROJECT}/databases/(default)/documents/${coll}/${id}`, fields: h.raw?.(coll, id, masked) ?? masked, createTime: T, updateTime: T }
    }
    if (method === 'GET' && url === ROOT) return json(200, { name: `projects/${PROJECT}/databases/(default)`, type: 'FIRESTORE_NATIVE', locationId: 'nam5', uid: 'x' })
    if (method === 'GET' && url.startsWith(`${DOCS}/`)) {
      const [p, q] = url.slice(DOCS.length + 1).split('?')
      const [coll, enc] = p.split('/'); const id = decodeURIComponent(enc)
      const mask = q.split('&').map(x => decodeURIComponent(x.split('=')[1]))
      if (h.hang?.(`${coll}/${id}`)) return hang()
      const f = h.fail?.(`${coll}/${id}`); if (f) return failed(f)
      if (!collections[coll]?.[id]) return json(404, { error: { code: 404, status: 'NOT_FOUND', message: `no ${id}` } })
      return json(200, docJson(coll, id, mask))
    }
    if (method === 'POST' && url === `${DOCS}:runQuery`) {
      const sq = JSON.parse(String(init.body)).structuredQuery
      const coll = sq.from[0].collectionId as string
      const eq = filtersOf(sq.where)
      const after = sq.startAt ? String(sq.startAt.values[0].referenceValue).split('/').pop()! : null
      const qp = `query:${coll}:${eq.map(e => e[1]).join(',')}:${after ?? ''}`
      if (h.hang?.(qp)) return hang()
      const f = h.fail?.(qp); if (f) return failed(f)
      const all = collections[coll] ?? {}
      const ids = Object.keys(all).sort().filter(id => eq.every(([k, v]) => all[id][k] === v)).filter(id => after === null || id > after).slice(0, sq.limit)
      const mask = sq.select.fields.map((x: any) => x.fieldPath)
      const rows = ids.map(id => ({ document: docJson(coll, id, mask), readTime: T }))
      return json(200, rows.length ? rows : [{ readTime: T }])
    }
    if (method === 'POST' && url === `${DOCS}:runAggregationQuery`) {
      const sq = JSON.parse(String(init.body)).structuredAggregationQuery.structuredQuery
      const coll = sq.from[0].collectionId as string
      const eq = filtersOf(sq.where)
      const call = `count:${coll}:${eq.map(e => e[1]).join(',')}`
      const all = collections[coll] ?? {}
      let n = Object.keys(all).filter(id => eq.every(([k, v]) => all[id][k] === v)).length
      if (h.countAdjust) n = h.countAdjust(call, n)
      return json(200, [{ result: { aggregateFields: { n: { integerValue: String(n) } } }, readTime: T, done: true }])
    }
    return json(400, { error: { code: 400, status: 'INVALID_ARGUMENT' } })
  }) as unknown as typeof fetch
}

const readers = (collections: RawCollections, h: Hooks = {}, over: Partial<FirestoreRestOptions> = {}) =>
  createFirestoreRestReaders({ target: EMU, identity: FAKE_ID, timeoutMs: 2_000, fetchImpl: restStub(collections, h), ...over })
/** A stub that answers every request with one fixed response. */
const fixed = (res: () => Response | Promise<Response>, seen: unknown[] = []) => (async (...a: unknown[]) => { seen.push(a); return res() }) as unknown as typeof fetch
const one = (fetchImpl: typeof fetch, over: Partial<FirestoreRestOptions> = {}) => createFirestoreRestReaders({ target: EMU, identity: FAKE_ID, timeoutMs: 2_000, fetchImpl, ...over })
const EV_MASK = SOURCE_FIELD_MASKS.events
const ASSET_MASK = SOURCE_FIELD_MASKS.mediaAssets
const docName = (coll: string, id: string) => `projects/${PROJECT}/databases/(default)/documents/${coll}/${id}`

// ═══ 1. production stays blocked ═══════════════════════════════════════════════
describe('WP-1 · production is refused before any request; the factories still throw', () => {
  it('a production target is refused at construction — no fetch, no URL is ever sent', () => {
    const seen: unknown[] = []
    const prodIdentity: FirestoreSourceIdentity = { kind: 'impersonated-service-account', verified: true, principal: 'rd-inventory-extractor@registerdesk-c91a3.iam.gserviceaccount.com', projectId: 'registerdesk-c91a3', databaseId: '(default)' }
    expect(() => createFirestoreRestReaders({ target: { kind: 'production', projectId: 'registerdesk-c91a3', databaseId: '(default)' }, identity: prodIdentity, timeoutMs: 1000, fetchImpl: fixed(() => json(200, {}), seen), auth: { bearerToken: () => 'canary-token' } })).toThrow(AdapterNotApprovedError)
    expect(seen).toEqual([])
  })
  it('the production Firestore source, counter and R2 factories still throw AdapterNotApprovedError', () => {
    const cfg = { projectId: 'registerdesk-c91a3', databaseId: '(default)', approvedPrincipal: 'rd-inventory-extractor@registerdesk-c91a3.iam.gserviceaccount.com' }
    expect(() => createProductionFirestoreSource(cfg)).toThrow(AdapterNotApprovedError)
    expect(() => createProductionFirestoreCounter(cfg)).toThrow(AdapterNotApprovedError)
    for (const d of ['metadata-worker', 'temporary-credentials'] as const) expect(() => createProductionR2Source(d)).toThrow(AdapterNotApprovedError)
  })
  it('emulator-only: loopback, demo-, a verified fake identity, NO credential, a bounded timeout', () => {
    const ok = { target: EMU, identity: FAKE_ID, timeoutMs: 1000, fetchImpl: fixed(() => json(200, {})) }
    expect(() => createFirestoreRestReaders(ok)).not.toThrow()
    expect(() => createFirestoreRestReaders({ ...ok, target: { ...EMU, hostPort: 'firestore.googleapis.com:443' } })).toThrow(/loopback/)
    expect(() => createFirestoreRestReaders({ ...ok, target: { ...EMU, projectId: 'registerdesk-c91a3' } })).toThrow(/demo-/)
    expect(() => createFirestoreRestReaders({ ...ok, identity: { kind: 'impersonated-service-account', verified: true, principal: 'x', projectId: PROJECT, databaseId: '(default)' } })).toThrow(/fake identity/)
    expect(() => createFirestoreRestReaders({ ...ok, identity: { ...FAKE_ID, verified: false } as any })).toThrow(/fake identity/)
    expect(() => createFirestoreRestReaders({ ...ok, auth: { bearerToken: () => 'canary-token' } })).toThrow(/no credential/)
    for (const t of [0, 1.5, REST_CLIENT_LIMITS.maxTimeoutMs + 1]) expect(() => createFirestoreRestReaders({ ...ok, timeoutMs: t })).toThrow(/timeout/)
    expect(() => createFirestoreRestReaders({ ...ok, target: { kind: 'other' } as any })).toThrow(InventoryTripwireError)
  })
})

// ═══ 2. request shapes ════════════════════════════════════════════════════════
describe('WP-1 · exactly four request shapes, masks mandatory', () => {
  const t: RestTarget = { origin: `http://${HOST}`, projectId: PROJECT, databaseId: '(default)' }
  it('builders: exact URLs and bodies (emulator and production origins)', () => {
    expect(buildGetDocumentRequestFor(t, 'events', 'race-a-Ab12')).toEqual({ method: 'GET', url: `${DOCS}/events/race-a-Ab12?mask.fieldPaths=uid&mask.fieldPaths=draftId&mask.fieldPaths=lifecycleStatus&mask.fieldPaths=status&mask.fieldPaths=moderationStatus` })
    const q = buildRunQueryRequestFor(t, { collection: 'mediaAssets', equals: [['organizerUid', 'u1'], ['eventId', 'e1'], ['status', 'ready']], startAfterId: 'a1', limit: 500 })
    expect(q.url).toBe(`${DOCS}:runQuery`)
    expect(q.body).toEqual({ structuredQuery: {
      select: { fields: ASSET_MASK.map(f => ({ fieldPath: f })) }, from: [{ collectionId: 'mediaAssets' }],
      orderBy: [{ field: { fieldPath: '__name__' }, direction: 'ASCENDING' }], limit: 500,
      where: { compositeFilter: { op: 'AND', filters: [['organizerUid', 'u1'], ['eventId', 'e1'], ['status', 'ready']].map(([f, v]) => ({ fieldFilter: { field: { fieldPath: f }, op: 'EQUAL', value: { stringValue: v } } })) } },
      startAt: { values: [{ referenceValue: docName('mediaAssets', 'a1') }], before: false },
    } })
    expect(buildRunAggregationQueryRequestFor(t, { collection: 'mediaAssets', equals: [['status', 'ready']] })).toEqual({ method: 'POST', url: `${DOCS}:runAggregationQuery`, body: { structuredAggregationQuery: {
      structuredQuery: { from: [{ collectionId: 'mediaAssets' }], where: { fieldFilter: { field: { fieldPath: 'status' }, op: 'EQUAL', value: { stringValue: 'ready' } } } },
      aggregations: [{ alias: 'n', count: {} }] } } })
    expect(buildDatabaseMetadataRequestFor(t)).toEqual({ method: 'GET', url: ROOT })
    const cfg = { projectId: 'registerdesk-c91a3', databaseId: '(default)', approvedPrincipal: 'x' }
    const prodRoot = `${PRODUCTION_FIRESTORE_ORIGIN}/v1/projects/registerdesk-c91a3/databases/(default)`
    expect(buildDatabaseMetadataRequest(cfg).url).toBe(prodRoot)
    expect(buildRunAggregationQueryRequest(cfg, { collection: 'mediaGalleries', equals: [] }).url).toBe(`${prodRoot}/documents:runAggregationQuery`)
    expect(buildGetDocumentRequest(cfg, 'system', 'businessConfiguration').url).toBe(`${prodRoot}/documents/system/businessConfiguration?mask.fieldPaths=mediaStudio.publicGalleryEnabled`)
    expect(buildRunQueryRequest(cfg, { collection: 'mediaGalleries', equals: [], startAfterId: null, limit: 100 }).url).toBe(`${prodRoot}/documents:runQuery`)
  })
  it('builders refuse — never clamp — page size, filter fields and values off the allow-list', () => {
    for (const limit of [0, 501, 1.5, -1]) expect(() => buildRunQueryRequestFor(t, { collection: 'mediaAssets', equals: [], startAfterId: null, limit }), String(limit)).toThrow(InventoryTripwireError)
    expect(() => buildRunQueryRequestFor(t, { collection: 'mediaAssets', equals: [['uploadedBy', 'x']], startAfterId: null, limit: 1 })).toThrow(/allow-list/)
    expect(() => buildRunQueryRequestFor(t, { collection: 'mediaGalleries', equals: [['organizerUid', 'x']], startAfterId: null, limit: 1 })).toThrow(/allow-list/)
    expect(() => buildRunQueryRequestFor(t, { collection: 'mediaAssets', equals: [['status', 'a'], ['status', 'b']], startAfterId: null, limit: 1 })).toThrow(/allow-list/)
    expect(() => buildRunQueryRequestFor(t, { collection: 'mediaAssets', equals: [['status', 'a/b']], startAfterId: null, limit: 1 })).toThrow(/safe identifier/)
    expect(() => buildRunQueryRequestFor(t, { collection: 'mediaAssets', equals: [], startAfterId: '../x', limit: 1 })).toThrow(InventoryTripwireError)
    expect(() => buildRunAggregationQueryRequestFor(t, { collection: 'mediaAssets', equals: [['status', 'failed']] })).toThrow(InventoryTripwireError)
    expect(() => buildGetDocumentRequestFor(t, 'registrations' as any, 'r1')).toThrow(InventoryTripwireError)
  })
  it('the request allow-list refuses everything else (writes, listing, other paths, a missing or altered mask)', () => {
    const ok = buildGetDocumentRequestFor(t, 'events', 'race-a-Ab12')
    expect(assertAllowedRestRequest(t, ok)).toBe('get')
    const bad: Array<{ method: 'GET' | 'POST'; url: string; body?: unknown }> = [
      { method: 'GET', url: `${DOCS}/events/race-a-Ab12` },                                          // no mask
      { method: 'GET', url: `${DOCS}/events/race-a-Ab12?mask.fieldPaths=uid` },                      // a narrower mask
      { method: 'GET', url: `${ok.url}&mask.fieldPaths=eventDetails` },                               // a wider mask
      { method: 'GET', url: `${ok.url}&pageSize=10` },                                                // another parameter
      { method: 'GET', url: `${DOCS}/registrations/r1?mask.fieldPaths=uid` },
      { method: 'GET', url: `${DOCS}/events/a/sub/b?mask.fieldPaths=uid` },
      { method: 'GET', url: `${DOCS}/mediaAssets` },                                                  // a listing
      { method: 'POST', url: `${DOCS}:commit`, body: {} },
      { method: 'POST', url: `${DOCS}:batchWrite`, body: {} },
      { method: 'POST', url: `${DOCS}:runQuery`, body: { structuredQuery: { from: [{ collectionId: 'mediaAssets' }], orderBy: [{ field: { fieldPath: '__name__' }, direction: 'ASCENDING' }], limit: 1 } } },   // no select
      { method: 'POST', url: `${DOCS}:runAggregationQuery`, body: { structuredAggregationQuery: { structuredQuery: { from: [{ collectionId: 'mediaAssets' }] }, aggregations: [{ alias: 'n', count: {} }, { alias: 's', sum: { field: { fieldPath: 'size' } } }] } } },
      { method: 'GET', url: `${ROOT}/collectionGroups/x/indexes` },
    ]
    for (const r of bad) expect(() => assertAllowedRestRequest(t, r as any), r.url).toThrow(InventoryTripwireError)
    const q = buildRunQueryRequestFor(t, { collection: 'mediaAssets', equals: [], startAfterId: null, limit: 1 }) as any
    for (const mutate of [(b: any) => { b.structuredQuery.select.fields.push({ fieldPath: 'originalFilename' }) }, (b: any) => { b.structuredQuery.limit = 501 }, (b: any) => { b.structuredQuery.orderBy = [] },
      (b: any) => { b.structuredQuery.where = { fieldFilter: { field: { fieldPath: 'uploadedBy' }, op: 'EQUAL', value: { stringValue: 'x' } } } }, (b: any) => { b.structuredQuery.offset = 5 }]) {
      const body = JSON.parse(JSON.stringify(q.body)); mutate(body)
      expect(() => assertAllowedRestRequest(t, { ...q, body })).toThrow(InventoryTripwireError)
    }
  })
  it('a source call whose mask is not EXACTLY the approved mask is refused before any request', async () => {
    const h: Hooks = { seen: [] }
    const { source } = readers(mainWorld().collections, h)
    await expect(source.getDocument('events', 'race-a-Ab12', ['uid'])).rejects.toThrow(/approved field mask/)
    await expect(source.getDocument('events', 'race-a-Ab12', [...EV_MASK, 'eventDetails'])).rejects.toThrow(/approved field mask/)
    await expect(source.queryPage({ collection: 'mediaAssets', equals: [], startAfterId: null, limit: 1, mask: [] })).rejects.toThrow(/approved field mask/)
    expect(h.seen).toEqual([])
  })
})

// ═══ 3. transport ═════════════════════════════════════════════════════════════
describe('WP-1 · transport: no redirects, real cancelling timeouts, byte caps, sanitized errors, WP-8 codes', () => {
  it('every request: redirect manual, an AbortSignal, the emulator bypass only, loopback', async () => {
    const h: Hooks = { seen: [] }
    const { source, counter, readDatabaseMetadata } = readers(mainWorld().collections, h)
    await source.getDocument('events', 'race-a-Ab12', EV_MASK)
    await source.queryPage({ collection: 'mediaGalleries', equals: [], startAfterId: null, limit: 2, mask: SOURCE_FIELD_MASKS.mediaGalleries })
    await counter.count({ collection: 'mediaGalleries', equals: [] })
    expect(await readDatabaseMetadata()).toEqual({ name: `projects/${PROJECT}/databases/(default)`, type: 'FIRESTORE_NATIVE' })
    expect(h.seen!.length).toBe(4)
    for (const s of h.seen!) {
      expect(s.init.redirect).toBe('manual')
      expect(s.init.signal).toBeInstanceOf(AbortSignal)
      expect((s.init.headers as Record<string, string>).Authorization).toBe('Bearer owner')
      expect(new URL(s.url).host).toBe(HOST)
    }
  })
  it('a redirect is never followed: one request, a non-transient numeric error', async () => {
    const seen: unknown[] = []
    const { source } = one(fixed(() => new Response(null, { status: 302, headers: { location: 'https://evil.example/steal' } }), seen))
    const e = await source.getDocument('events', 'race-a-Ab12', EV_MASK).catch(x => x)
    expect(e).toBeInstanceOf(FirestoreRestError); expect(e.code).toBe(302); expect(isTransientSourceError(e)).toBe(false)
    expect(seen).toHaveLength(1)
  })
  it('error mapping: HTTP statuses, ABORTED, network failure — compatible with WP-8 and sourceCause', async () => {
    const table: Array<[() => Response, number | string, boolean]> = [
      [() => json(429, {}), 429, true], [() => json(500, {}), 500, true], [() => json(502, {}), 502, true], [() => json(503, {}), 503, true], [() => json(504, {}), 504, true],
      [() => json(400, {}), 400, false], [() => json(401, {}), 401, false], [() => json(403, {}), 403, false], [() => json(404, {}), 404, false], [() => json(412, {}), 412, false],
      [() => json(409, { error: { code: 409, status: 'ABORTED' } }), 'ABORTED', true], [() => json(409, { error: { status: 'ALREADY_EXISTS' } }), 409, false],
    ]
    for (const [res, code, transient] of table) {
      const { counter } = one(fixed(res))                                         // a 404 is "missing" only for a document GET
      const e = await counter.count({ collection: 'mediaGalleries', equals: [] }).catch(x => x)
      expect(e, String(code)).toBeInstanceOf(FirestoreRestError)
      expect(e.code).toBe(code)
      expect(isTransientSourceError(e), String(code)).toBe(transient)
      expect(isTransientRestCode(code)).toBe(transient)
      expect(sourceCause(e)).toBe(typeof code === 'number' ? `HTTP_${code}` : code)
    }
    const net = await one((async () => { throw new TypeError('fetch failed: getaddrinfo canary-host') }) as any).counter.count({ collection: 'mediaGalleries', equals: [] }).catch(x => x)
    expect(net.code).toBe('UNAVAILABLE'); expect(isTransientSourceError(net)).toBe(true); expect(net.message).not.toMatch(/canary/)
  })
  it('the per-call timeout REALLY cancels the request (the transport sees the abort) → TIMEOUT', async () => {
    let aborted = false
    const hanging = (async (_u: unknown, init: RequestInit) => new Promise<Response>((_, rej) => { init.signal!.addEventListener('abort', () => { aborted = true; rej(init.signal!.reason) }, { once: true }) })) as unknown as typeof fetch
    const t0 = Date.now()
    const e = await one(hanging, { timeoutMs: 50 }).source.getDocument('events', 'race-a-Ab12', EV_MASK).catch(x => x)
    expect(aborted).toBe(true); expect(e.code).toBe('TIMEOUT'); expect(isTransientSourceError(e)).toBe(true)
    expect(Date.now() - t0).toBeLessThan(1500)
    // a body that stalls after the headers is cancelled by the same signal
    const slowBody = (async (_u: unknown, init: RequestInit) => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{')); init.signal!.addEventListener('abort', () => c.error(init.signal!.reason)) } }), { status: 200 })) as unknown as typeof fetch
    const e2 = await one(slowBody, { timeoutMs: 50 }).source.getDocument('events', 'race-a-Ab12', EV_MASK).catch(x => x)
    expect(e2.code).toBe('TIMEOUT')
  })
  it('byte caps: a declared or streamed body over 8 MiB, non-JSON and non-UTF-8 → INVALID_RESPONSE (not retried)', async () => {
    const big = REST_CLIENT_LIMITS.maxResponseBytes + 1
    const declared = await one(fixed(() => new Response('{}', { status: 200, headers: { 'content-length': String(big) } }))).counter.count({ collection: 'mediaGalleries', equals: [] }).catch(x => x)
    expect(declared.code).toBe('INVALID_RESPONSE'); expect(isTransientSourceError(declared)).toBe(false)
    const streamed = await one(fixed(() => new Response(new ReadableStream({ start(c) { for (let i = 0; i < 9; i++) c.enqueue(new Uint8Array(1024 * 1024)); c.close() } }), { status: 200 }))).counter.count({ collection: 'mediaGalleries', equals: [] }).catch(x => x)
    expect(streamed.code).toBe('INVALID_RESPONSE')
    expect((await one(fixed(() => new Response('not json', { status: 200 }))).counter.count({ collection: 'mediaGalleries', equals: [] }).catch(x => x)).code).toBe('INVALID_RESPONSE')
    expect((await one(fixed(() => new Response(new Uint8Array([0xff, 0xfe, 0x7b]), { status: 200 }))).counter.count({ collection: 'mediaGalleries', equals: [] }).catch(x => x)).code).toBe('INVALID_RESPONSE')
  })
  it('errors are sanitized: never a response body, a URL, a document id or a header', async () => {
    const secretBody = { error: { code: 403, message: 'CANARY secret detail for canary.user@example.com', status: 'PERMISSION_DENIED' } }
    for (const res of [() => json(403, secretBody), () => json(409, secretBody), () => new Response('CANARY not json', { status: 200 })]) {
      const e = await one(fixed(res)).source.getDocument('events', 'race-secret-Ab12', EV_MASK).catch(x => x)
      const text = `${e.message} ${String(e.stack ?? '')} ${JSON.stringify(e)}`
      expect(text).not.toMatch(CANARY); expect(text).not.toContain('race-secret-Ab12'); expect(text).not.toContain('http://'); expect(text).not.toContain('Bearer')
    }
  })
})

// ═══ 4. response validation ═══════════════════════════════════════════════════
describe('WP-1 · the response must honour the request', () => {
  const docRes = (over: Record<string, unknown> = {}, fields: Record<string, unknown> = { uid: { stringValue: 'org1' } }) => () => json(200, { name: docName('events', 'race-a-Ab12'), fields, createTime: T, updateTime: T, ...over })
  const get = (res: () => Response) => one(fixed(res)).source.getDocument('events', 'race-a-Ab12', EV_MASK)
  it('document GET: 404 → null; another id, collection or project → tripwire; malformed → INVALID_RESPONSE', async () => {
    expect(await get(() => json(404, {}))).toBeNull()
    expect(await get(docRes())).toEqual({ uid: 'org1' })
    for (const name of [docName('events', 'race-b-Ab12'), docName('mediaSettings', 'race-a-Ab12'), 'projects/other/databases/(default)/documents/events/race-a-Ab12', docName('events', 'race-a-Ab12/x/y')]) {
      await expect(get(docRes({ name }))).rejects.toThrow(InventoryTripwireError)
    }
    expect((await get(docRes({ extra: 1 })).catch(x => x)).code).toBe('INVALID_RESPONSE')
    expect((await get(() => json(200, [])).catch(x => x)).code).toBe('INVALID_RESPONSE')
  })
  it('a field OUTSIDE the mask (top-level or nested) is a tripwire — the server ignored the mask', async () => {
    await expect(get(docRes({}, { uid: { stringValue: 'o' }, eventDetails: { mapValue: { fields: { contactEmail: { stringValue: 'canary@x' } } } } }))).rejects.toThrow(/outside the requested mask/)
    const asset = (fields: Record<string, unknown>) => one(fixed(() => json(200, [{ document: { name: docName('mediaAssets', 'a1'), fields }, readTime: T }])))
      .source.queryPage({ collection: 'mediaAssets', equals: [], startAfterId: null, limit: 5, mask: ASSET_MASK })
    await expect(asset({ renditions: { mapValue: { fields: { original: { mapValue: { fields: {} } } } } } })).rejects.toThrow(/outside the requested mask/)
    await expect(asset({ renditions: { stringValue: 'not a map' } })).rejects.toThrow(/outside the requested mask/)
    await expect(asset({ originalFilename: { stringValue: 'CANARY.jpg' } })).rejects.toThrow(/outside the requested mask/)
    expect(await asset({ renditions: { mapValue: { fields: { medium: { mapValue: { fields: { path: { stringValue: 'p' } } } } } } } })).toEqual([{ id: 'a1', data: { renditions: { medium: { path: 'p' } } } }])
  })
  it('query pages: strictly ascending ids after the cursor, ≤ limit, the queried collection, no skipped results', async () => {
    const page = (rows: unknown[], q: Partial<{ startAfterId: string | null; limit: number }> = {}) => one(fixed(() => json(200, rows)))
      .source.queryPage({ collection: 'mediaGalleries', equals: [], startAfterId: q.startAfterId ?? null, limit: q.limit ?? 5, mask: SOURCE_FIELD_MASKS.mediaGalleries })
    const row = (id: string, coll = 'mediaGalleries') => ({ document: { name: docName(coll, id), fields: {} }, readTime: T })
    expect(await page([row('g1'), row('g2'), { readTime: T, done: true }])).toEqual([{ id: 'g1', data: {} }, { id: 'g2', data: {} }])
    expect(await page([{ readTime: T }])).toEqual([])
    await expect(page([row('g2'), row('g1')])).rejects.toThrow(InventoryTripwireError)
    await expect(page([row('g1'), row('g1')])).rejects.toThrow(InventoryTripwireError)
    await expect(page([row('g1')], { startAfterId: 'g1' })).rejects.toThrow(InventoryTripwireError)
    await expect(page([row('g1'), row('g2'), row('g3')], { limit: 2 })).rejects.toThrow(InventoryTripwireError)
    await expect(page([row('a1', 'mediaAssets')])).rejects.toThrow(InventoryTripwireError)
    await expect(page([{ readTime: T, skippedResults: 3 }])).rejects.toThrow(InventoryTripwireError)
    expect((await page({ document: 1 } as any).catch(x => x)).code).toBe('INVALID_RESPONSE')
    expect((await page([{ document: row('g1').document, extra: 1 }]).catch(x => x)).code).toBe('INVALID_RESPONSE')
  })
  it('count responses: exactly one result with a decimal integerValue; anything else → INVALID_RESPONSE', async () => {
    const count = (body: unknown) => one(fixed(() => json(200, body))).counter.count({ collection: 'mediaGalleries', equals: [] })
    const r = (n: unknown) => ({ result: { aggregateFields: { n } }, readTime: T, done: true })
    expect(await count([r({ integerValue: '7' })])).toBe(7)
    for (const b of [[], [r({ integerValue: '7' }), r({ integerValue: '7' })], [r({ integerValue: '-1' })], [r({ integerValue: 'x' })], [r({ doubleValue: 7 })], [r({ integerValue: 7 })],
      [{ result: { aggregateFields: { n: { integerValue: '1' }, s: { integerValue: '2' } } } }], [{ ...r({ integerValue: '1' }), extra: true }], {}]) {
      expect((await count(b).catch(x => x)).code, JSON.stringify(b)).toBe('INVALID_RESPONSE')
    }
  })
  it('database metadata: this exact database, Firestore Native only', async () => {
    const md = (body: unknown) => one(fixed(() => json(200, body))).readDatabaseMetadata()
    expect(await md({ name: `projects/${PROJECT}/databases/(default)`, type: 'FIRESTORE_NATIVE' })).toEqual({ name: `projects/${PROJECT}/databases/(default)`, type: 'FIRESTORE_NATIVE' })
    await expect(md({ name: `projects/${PROJECT}/databases/other`, type: 'FIRESTORE_NATIVE' })).rejects.toThrow(InventoryTripwireError)
    await expect(md({ name: `projects/${PROJECT}/databases/(default)`, type: 'DATASTORE_MODE' })).rejects.toThrow(/Firestore Native/)
    expect((await md({ type: 'FIRESTORE_NATIVE' }).catch(x => x)).code).toBe('INVALID_RESPONSE')
  })
})

// ═══ 5. decoding ══════════════════════════════════════════════════════════════
describe('WP-1 · safe decoding', () => {
  const ctx = { projectId: PROJECT, databaseId: '(default)' }
  const dec = (v: unknown) => decodeRestValue(v, ctx)
  it('every supported kind, strictly', () => {
    expect(dec({ nullValue: null })).toBeNull(); expect(dec({ nullValue: 'NULL_VALUE' })).toBeNull()
    expect(dec({ booleanValue: true })).toBe(true); expect(dec({ stringValue: 'x' })).toBe('x')
    expect(dec({ integerValue: '42' })).toBe(42); expect(dec({ integerValue: '-9007199254740991' })).toBe(-9007199254740991)
    expect(dec({ doubleValue: 1.5 })).toBe(1.5)
    expect(dec({ timestampValue: '2026-11-24T10:00:00.123456Z' })).toBe(Date.parse('2026-11-24T10:00:00.123Z'))
    expect(dec({ timestampValue: '2026-11-24T10:00:00+05:30' })).toBe(Date.parse('2026-11-24T04:30:00Z'))
    expect(dec({ referenceValue: `projects/${PROJECT}/databases/(default)/documents/events/race-a-Ab12` })).toBe('events/race-a-Ab12')
    expect(dec({ arrayValue: { values: [{ stringValue: 'a' }, { integerValue: '1' }] } })).toEqual(['a', 1]); expect(dec({ arrayValue: {} })).toEqual([])
    expect(dec({ mapValue: { fields: { a: { booleanValue: false } } } })).toEqual({ a: false }); expect(dec({ mapValue: {} })).toEqual({})
  })
  it('refuses — never coerces — unsafe numbers, bad timestamps, foreign references, malformed values', () => {
    for (const v of [{ integerValue: '9007199254740993' }, { integerValue: '1e3' }, { integerValue: 1.5 }, { doubleValue: 'NaN' }, { doubleValue: 'Infinity' }, { doubleValue: '1.5' },
      { timestampValue: '2026-11-24' }, { timestampValue: 'yesterday' }, { timestampValue: 1700000000 },
      { referenceValue: 'projects/other/databases/(default)/documents/events/x' }, { referenceValue: `projects/${PROJECT}/databases/other/documents/events/x` },
      { referenceValue: `projects/${PROJECT}/databases/(default)/documents/events` }, { referenceValue: `projects/${PROJECT}/databases/(default)/documents/events/..` },
      {}, { stringValue: 'a', integerValue: '1' }, { stringValue: 1 }, { booleanValue: 'true' }, null, 'x', [], { nullValue: 0 }, { arrayValue: { values: 'x' } }, { mapValue: [] }]) {
      expect(() => dec(v), JSON.stringify(v)).toThrow(FirestoreDecodeError)
    }
  })
  it('bounds: depth ≤ 32 and ≤ 10,000 entries per map or array', () => {
    let deep: unknown = { stringValue: 'x' }
    for (let i = 0; i < REST_DECODE_LIMITS.maxDepth; i++) deep = { mapValue: { fields: { k: deep } } }
    expect(() => dec(deep)).not.toThrow()
    expect(() => dec({ mapValue: { fields: { k: deep } } })).toThrow(/too deep/)
    const many = (n: number) => Array.from({ length: n }, () => ({ nullValue: null }))
    expect(() => dec({ arrayValue: { values: many(10_000) } })).not.toThrow()
    expect(() => dec({ arrayValue: { values: many(10_001) } })).toThrow(/too many/)
    expect(() => decodeRestFields(Object.fromEntries(many(10_001).map((v, i) => [`k${i}`, v])), ctx)).toThrow(/too many/)
  })
  it('prototype pollution is impossible: "__proto__" is an ordinary own key', () => {
    const fields = JSON.parse('{"__proto__":{"mapValue":{"fields":{"polluted":{"booleanValue":true}}}},"constructor":{"stringValue":"c"}}')
    const out = decodeRestFields(fields, ctx) as any
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype)
    expect(Object.prototype.hasOwnProperty.call(out, '__proto__')).toBe(true)
    expect(out.polluted).toBeUndefined(); expect(({} as any).polluted).toBeUndefined()
    expect(out.constructor).toBe('c')
  })
  it('D-a: bytes, geo points and unknown kinds → an inert, unambiguous marker (frozen, empty, no content)', () => {
    const m = [dec({ bytesValue: 'Q0FOQVJZ' }), dec({ geoPointValue: { latitude: 1, longitude: 2 } }), dec({ vectorValue: { values: [1] } })]
    expect(m.map(unsupportedFirestoreKind)).toEqual(['bytesValue', 'geoPointValue', 'unknown'])
    for (const x of m) {
      expect(isUnsupportedFirestoreValue(x)).toBe(true); expect(Object.isFrozen(x)).toBe(true); expect(x).toHaveLength(0)
      expect(JSON.stringify(x)).toBe('[]'); expect(typeof x).not.toBe('string'); expect(x).not.toBeNull(); expect(x).not.toBeUndefined()
    }
    for (const real of [[], dec({ arrayValue: {} }), JSON.parse('[]')]) expect(isUnsupportedFirestoreValue(real)).toBe(false)   // no collision
  })
  it('assertFieldsWithinMask: parent paths cover subtrees; anything else trips; masks are mandatory and simple', () => {
    expect(() => assertFieldsWithinMask({ eventLimitOverrides: { mapValue: { fields: { anything: { stringValue: 'x' } } } } }, ['eventLimitOverrides'])).not.toThrow()
    expect(() => assertFieldsWithinMask(undefined, ['uid'])).not.toThrow()
    expect(() => assertFieldsWithinMask({ x: { stringValue: 'x' } }, ['uid'])).toThrow(/outside/)
    expect(() => assertFieldsWithinMask({ mediaStudio: { mapValue: { fields: { other: { booleanValue: true } } } } }, ['mediaStudio.publicGalleryEnabled'])).toThrow(/outside/)
    expect(() => assertFieldsWithinMask({}, [])).toThrow(/mandatory/)
    for (const bad of ['a..b', '`a`', 'a b', '*', '']) expect(() => assertFieldsWithinMask({}, [bad])).toThrow(InventoryTripwireError)
  })
})

// ═══ 6. through the extractor ═════════════════════════════════════════════════
defineFirestoreSourceConformance('REST source over the in-process REST stub (masks honoured)', (collections, hooks) => readers(collections, { fail: hooks?.fail, hang: hooks?.hang }).source)

describe('WP-1 · extraction through the REST source', () => {
  const comparable = (d: SanitizedDataset) => ({ records: d.records, findings: d.findings, errors: d.errors, incomplete: d.incomplete, totals: d.totals, extraction: d.extraction.firestore.state })

  it('equals the in-memory fake source exactly (records, findings, errors, completeness) — and the counter matches', async () => {
    const w = mainWorld()
    const viaFake = await extractFirestoreMetadata({ source: createFakeFirestoreSource(w.collections), counter: createFakeFirestoreCounter(w.collections), start: { projectId: PROJECT, environment: 'emulator' }, retry: noSleep })
    const r = readers(w.collections)
    const viaRest = await extractFirestoreMetadata({ source: r.source, counter: r.counter, start: { projectId: PROJECT, environment: 'emulator' }, retry: noSleep })
    // the server mask hides unmasked fields, so the fake's UNKNOWN_SOURCE_FIELD notice cannot occur over REST
    const fakeView = comparable(viaFake)
    fakeView.findings = fakeView.findings.filter(f => f.code !== 'UNKNOWN_SOURCE_FIELD')
    expect(comparable(viaRest)).toEqual(fakeView)
    expect(viaRest.extraction.firestore.state).toBe('exhausted')
    expect(viaRest.incomplete.filter(i => /^count /.test(i.reason))).toEqual([])
    expect(validateDataset(JSON.parse(JSON.stringify(viaRest))).ok).toBe(true)
    expect(JSON.stringify(viaRest)).not.toMatch(CANARY)
    expect(r.counter.identity()).toBe(r.source.identity())                         // the SAME identity object
  })

  it('WP-8: a transient 503 on an event read is retried and recovers; 401/403 are NEVER retried and keep the dataset un-importable', async () => {
    const w = mainWorld()
    let n = 0
    const transient = readers(w.collections, { fail: p => (p === 'events/race-a-Ab12' && n++ < 1 ? Object.assign(new Error('x'), { code: 503 }) : null) })
    const ok = await extractFirestoreMetadata({ source: transient.source, counter: transient.counter, start: { projectId: PROJECT, environment: 'emulator' }, retry: noSleep })
    expect(n).toBe(2); expect(ok.errors).toEqual([])
    for (const status of [401, 403]) {
      const h: Hooks = { seen: [], fail: p => (p === 'events/race-b-Ab12' ? Object.assign(new Error('denied'), { code: status }) : null) }
      const r = readers(w.collections, h)
      const d = await extractFirestoreMetadata({ source: r.source, counter: r.counter, start: { projectId: PROJECT, environment: 'emulator' }, retry: noSleep })
      expect(h.seen!.filter(s => s.url.includes('/events/race-b-Ab12')).length).toBe(1)                  // exactly one attempt
      expect(d.errors).toContainEqual({ stage: 'firestore', where: 'events/race-b-Ab12', cause: `HTTP_${status}` })
      expect(d.incomplete).toContainEqual({ stage: 'firestore', reason: 'event race-b-Ab12 unreadable', resumable: false })
      expect(isDatasetComplete({ ...d, extraction: { ...d.extraction, r2: { ...d.extraction.r2, state: 'complete' } } })).toBe(false)
    }
  })

  it('WP-10: a REST count that disagrees blocks the dataset (never complete)', async () => {
    const w = mainWorld()
    const r = readers(w.collections, { countAdjust: (call, n) => (call === 'count:mediaGalleries:' ? n + 1 : n) })
    const d = await extractFirestoreMetadata({ source: r.source, counter: r.counter, start: { projectId: PROJECT, environment: 'emulator' }, retry: noSleep })
    expect(d.incomplete.some(i => /^count mismatch: mediaGalleries/.test(i.reason) && !i.resumable)).toBe(true)
  })

  it('D-a end to end: unsupported values become INVALID_FIELD_VALUE findings — never strings, null or dropped silently', async () => {
    const w = mainWorld()
    const bytes = { bytesValue: Buffer.from('CANARY-BYTES').toString('base64') }
    const geo = { geoPointValue: { latitude: 9.9, longitude: 76.2 } }
    const r = readers(w.collections, {
      raw: (coll, id, masked: any) => {
        const m = JSON.parse(JSON.stringify(masked))
        if (coll === 'mediaAssets' && id === 'evA-a2') { m.renditions.mapValue.fields.medium.mapValue.fields.etag = bytes; m.renditions.mapValue.fields.thumbnail = geo }
        if (coll === 'mediaGalleries' && id === 'g02') m.galleryId = { vectorValue: { values: [] } }
        if (coll === 'system' && id === 'businessConfiguration') m.mediaStudio.mapValue.fields.publicGalleryEnabled = bytes
        if (coll === 'mediaSettings' && id === 'org2') m.eventLimitOverrides = geo
        if (coll === 'events' && id === 'race-b-Ab12') m.moderationStatus = bytes
        return m
      },
    })
    const d = await extractFirestoreMetadata({ source: r.source, counter: r.counter, start: { projectId: PROJECT, environment: 'emulator' }, retry: noSleep })
    const inv = (collection: string, id: string, field: string) => expect(d.findings, `${collection}/${id}/${field}`).toContainEqual({ code: 'INVALID_FIELD_VALUE', collection, id, field })
    inv('mediaAssets', 'evA-a2', 'renditions.medium.etag')
    inv('mediaAssets', 'evA-a2', 'renditions.thumbnail')
    inv('mediaGalleries', 'g02', 'galleryId')
    inv('system', 'businessConfiguration', 'mediaStudio.publicGalleryEnabled')
    // media-settings findings are keyed by the organizer's PSEUDONYM (the raw uid is never recorded)
    const settingsFinding = d.findings.filter(f => f.code === 'INVALID_FIELD_VALUE' && f.collection === 'mediaSettings' && f.field === 'eventLimitOverrides')
    expect(settingsFinding).toHaveLength(1); expect(settingsFinding[0].id).toMatch(/^o_[a-f0-9]{24}$/)
    expect(JSON.stringify(d.findings)).not.toContain('org2')
    inv('events', 'race-b-Ab12', 'moderationStatus')
    const a2 = d.records.mediaAssets.find(a => a.id === 'evA-a2')!
    expect(a2.renditions.medium!.etag).toBeNull(); expect(a2.renditions.thumbnail).toBeNull()                 // not copied
    expect(d.records.galleries.find(g => g.id === 'g02')!.galleryId).toBeNull()
    expect(d.records.businessConfiguration!.mediaStudio.publicGalleryEnabled).toBeNull()
    const text = JSON.stringify(d)
    expect(text).not.toContain(bytes.bytesValue); expect(text).not.toMatch(CANARY); expect(text).not.toContain('76.2')
    expect(validateDataset(JSON.parse(text)).ok).toBe(true)
  })
})

// ═══ 7. purity ════════════════════════════════════════════════════════════════
describe('WP-1 · module boundaries', () => {
  const src = (f: string) => fs.readFileSync(path.join(process.cwd(), 'features/media-studio/inventory/extraction/production', f), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
  it('the decoder is pure; the client uses only the injected fetch — no env, files, sockets, SDKs or logging', () => {
    const values = src('firestoreRestValues.ts')
    expect(values.match(/^import .*$/gm)).toEqual([`import { InventoryTripwireError } from '../../inventoryGuards'`])
    expect(values).not.toMatch(/fetch\(|process\.|['"]node:|readFileSync|console\./)
    const client = src('firestoreRestClient.ts')
    expect(client).not.toMatch(/process\.env|node:(http|https|net|tls|dns|fs|child_process)|firebase-admin|google-auth-library|readFileSync|console\./)
    const specifiers = [...client.matchAll(/\bfrom '([^']+)'/g)].map(m => m[1])
    expect(specifiers.length).toBeGreaterThan(3)
    expect(specifiers.every(s => s.startsWith('./') || s.startsWith('../')), specifiers.join(',')).toBe(true)
    expect(client).toMatch(/kind === 'production'\) throw new AdapterNotApprovedError/)
  })
  it('the design adapter still contains no network code and does not import the client', () => {
    const adapter = src('firestoreProductionAdapter.ts')
    expect(adapter).not.toMatch(/\bfetch\(|firestoreRestClient|process\.env/)
  })
})
