// RD-STORAGE-07 Phase 2C.4 — EMULATOR-ONLY writer used by the dataset importer.
//
// The only module in the inventory tooling that writes, and it can write only to a LOOPBACK Firestore
// emulator under a DEDICATED `demo-rdinv-` project, only to the five inventory collections, via exactly two
// request shapes: PATCH …/documents/{collection}/{id} (seed) and DELETE …/documents/{collection}/{id} (the
// test-only reset). Everything else is a tripwire before any request is sent.
//
// RD-STORAGE Commit 1 — the reset used to call the emulator's whole-project "clear all data" endpoint, which wiped
// EVERY collection of the project (with the old default demo-registerdesk: the shared development emulator). It now
// deletes only the inventory collections' documents, one at a time; the whole-project endpoint is no longer permitted.

import { DEDICATED_PROJECT_REFUSAL, InventoryTripwireError, isDedicatedInventoryProject, parseLoopbackHost } from '../inventoryGuards'
import { INVENTORY_COLLECTIONS, createEmulatorFirestore, documentsBase, type InventoryCollection } from '../emulatorFirestore'

type RestValue = Record<string, unknown>
function toRest(v: unknown): RestValue | undefined {
  if (v === null || v === undefined) return undefined
  if (typeof v === 'boolean') return { booleanValue: v }
  if (typeof v === 'number') { if (!Number.isSafeInteger(v)) throw new Error('only integers are seeded'); return { integerValue: String(v) } }
  if (typeof v === 'string') return { stringValue: v }
  if (Array.isArray(v)) return { arrayValue: { values: v.map(toRest).filter(Boolean) } }
  if (typeof v === 'object') return { mapValue: { fields: toRestFields(v as Record<string, unknown>) } }
  throw new Error('unsupported value type')
}
/** Null/undefined fields are OMITTED (a missing field stays missing, exactly as in the source). */
export function toRestFields(o: Record<string, unknown>): Record<string, RestValue> {
  const out: Record<string, RestValue> = {}
  for (const [k, v] of Object.entries(o)) { const r = toRest(v); if (r) out[k] = r }
  return out
}

export interface EmulatorSeeder {
  /** True when none of the five inventory collections holds a document. */
  isEmpty(): Promise<boolean>
  /** TEST-ONLY: deletes every document of the five inventory collections (and nothing else), one at a time. */
  resetTestOnly(): Promise<{ deleted: number }>
  write(collection: InventoryCollection, id: string, data: Record<string, unknown>): Promise<void>
}

export function assertAllowedSeedRequest(hostPort: string, projectId: string, method: string, url: string): void {
  const base = documentsBase(hostPort, projectId)
  if ((method === 'PATCH' || method === 'DELETE') && url.startsWith(`${base}/`)) {
    const rest = url.slice(base.length + 1).split('/')
    if (rest.length === 2 && (INVENTORY_COLLECTIONS as readonly string[]).includes(rest[0]) && rest[1] !== '' && !rest[1].includes(':')) return
  }
  throw new InventoryTripwireError(`emulator seed ${method} is not a permitted request`)
}

export function createEmulatorSeeder(opts: { hostPort: string; projectId: string; fetchImpl?: typeof fetch }): EmulatorSeeder {
  const host = parseLoopbackHost(opts.hostPort)
  if (!host) throw new InventoryTripwireError('the import target must be a loopback emulator host:port')
  if (!isDedicatedInventoryProject(opts.projectId)) throw new InventoryTripwireError(DEDICATED_PROJECT_REFUSAL)
  const doFetch = opts.fetchImpl ?? globalThis.fetch
  const reader = createEmulatorFirestore({ hostPort: host.hostPort, projectId: opts.projectId, fetchImpl: opts.fetchImpl })
  const base = documentsBase(host.hostPort, opts.projectId)
  const send = async (method: 'PATCH' | 'DELETE', url: string, body?: unknown) => {
    assertAllowedSeedRequest(host.hostPort, opts.projectId, method, url)
    const res = await doFetch(url, { method, headers: { Authorization: 'Bearer owner', ...(body ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) })
    if (!res.ok) throw new Error(`emulator ${method} failed (${res.status})`)
  }
  return {
    async isEmpty() {
      for (const c of INVENTORY_COLLECTIONS) if ((await reader.queryPage({ collection: c, equals: [], startAfterId: null, limit: 1 })).length) return false
      return true
    },
    async resetTestOnly() {
      let deleted = 0
      for (const c of INVENTORY_COLLECTIONS) {
        // Bounded pages; each pass re-reads from the start because the previous page's documents are gone.
        for (let guard = 0; guard < 100_000; guard++) {
          const page = await reader.queryPage({ collection: c, equals: [], startAfterId: null, limit: 300 })
          if (page.length === 0) break
          for (const d of page) { await send('DELETE', `${base}/${c}/${encodeURIComponent(d.id)}`); deleted++ }
        }
      }
      return { deleted }
    },
    async write(collection, id, data) {
      if (!(INVENTORY_COLLECTIONS as readonly string[]).includes(collection)) throw new InventoryTripwireError('collection not seedable')
      await send('PATCH', `${base}/${collection}/${encodeURIComponent(id)}`, { fields: toRestFields(data) })
    },
  }
}
