// RD-STORAGE-09 · P2.3 WP-10 — the EMULATOR counting port (countCrossCheck.ts) for the local, demo- Firestore emulator.
//
// A separate client from emulatorFirestore.ts on purpose: that client's request allow-list is pinned to exactly two
// shapes (GET a document, POST :runQuery) and stays untouched. This one can issue exactly ONE request shape —
//   POST …/documents:runAggregationQuery   with a single count() aggregation over a structured query —
// to a LOOPBACK host for a `demo-` project, with no credential (the emulator's local `Bearer owner` bypass only).
// Every request is checked against that allow-list before it is sent. Counts carry no document data.
// There is no production counter: that is WP-1/WP-2 work and does not exist.

import { DEDICATED_PROJECT_REFUSAL, InventoryTripwireError, isDedicatedInventoryProject, parseLoopbackHost, readOnlySurface } from '../inventoryGuards'
import { EmulatorFirestoreError, documentsBase } from '../emulatorFirestore'
import { assertAllowedCount, checkCount, type FirestoreCountSource } from './countCrossCheck'
import { FAKE_SOURCE_TEST_PSEUDONYM_KEY } from './pseudonym'

/** The only permitted request: one aggregation POST. Anything else is a tripwire before it reaches the network. */
export function assertAllowedCountRequest(base: string, method: string, url: string): void {
  if (method === 'POST' && url === `${base}:runAggregationQuery`) return
  throw new InventoryTripwireError(`Firestore ${method} ${url.replace(base, '<documents>')} is not a permitted count request`)
}

export function createEmulatorFirestoreCounter(opts: { hostPort: string; projectId: string; fetchImpl?: typeof fetch }): FirestoreCountSource {
  const host = parseLoopbackHost(opts.hostPort)
  if (!host) throw new InventoryTripwireError('the Firestore target must be a loopback emulator host:port')
  if (!isDedicatedInventoryProject(opts.projectId)) throw new InventoryTripwireError(DEDICATED_PROJECT_REFUSAL)
  const base = documentsBase(host.hostPort, opts.projectId)
  const doFetch = opts.fetchImpl ?? globalThis.fetch

  const counter: FirestoreCountSource = {
    // The emulator holds only synthetic data: it reads as a FAKE (test) source, like the in-memory fake.
    identity: () => ({ kind: 'fake', verified: true, principal: null, projectId: opts.projectId, testPseudonymKey: FAKE_SOURCE_TEST_PSEUDONYM_KEY }),
    async count(q) {
      assertAllowedCount(q)
      const filters = q.equals.map(([field, value]) => ({ fieldFilter: { field: { fieldPath: field }, op: 'EQUAL', value: { stringValue: value } } }))
      const structuredQuery: Record<string, unknown> = { from: [{ collectionId: q.collection }] }
      if (filters.length === 1) structuredQuery.where = filters[0]
      else if (filters.length > 1) structuredQuery.where = { compositeFilter: { op: 'AND', filters } }
      const url = `${base}:runAggregationQuery`
      assertAllowedCountRequest(base, 'POST', url)
      const res = await doFetch(url, {
        method: 'POST',
        headers: { Authorization: 'Bearer owner', 'Content-Type': 'application/json' },
        body: JSON.stringify({ structuredAggregationQuery: { structuredQuery, aggregations: [{ alias: 'n', count: {} }] } }),
      })
      if (!res.ok) throw new EmulatorFirestoreError(res.status, `emulator count failed (${res.status})`)
      const rows = await res.json() as Array<{ result?: { aggregateFields?: { n?: { integerValue?: unknown } } } }>
      const raw = rows.find(r => r.result)?.result?.aggregateFields?.n?.integerValue
      return checkCount(typeof raw === 'string' && /^\d{1,15}$/.test(raw) ? Number(raw) : typeof raw === 'number' ? raw : Number.NaN)
    },
  }
  return readOnlySurface(counter, 'emulatorFirestoreCounter')
}
