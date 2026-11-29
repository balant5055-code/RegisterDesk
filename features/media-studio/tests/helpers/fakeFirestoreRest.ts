// Test helper — an in-process, LOOPBACK stand-in for the Firestore emulator's REST API (the subset the
// inventory client uses: GET one document, POST :runQuery with EQUAL filters, __name__ order,
// startAt-after and limit). Every request is recorded; anything else is answered 400 and recorded as
// a refused request, so tests can prove no write endpoint was ever called.

import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { decodeFields } from '@/features/media-studio/inventory/emulatorFirestore'

type Json = null | boolean | number | string | Json[] | { [k: string]: Json }
export type Collections = Record<string, Record<string, Record<string, unknown>>>

export function encodeValue(v: unknown): Record<string, unknown> {
  if (v === null || v === undefined) return { nullValue: null }
  if (typeof v === 'boolean') return { booleanValue: v }
  if (typeof v === 'number') return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v }
  if (typeof v === 'string') return { stringValue: v }
  if (Array.isArray(v)) return { arrayValue: { values: v.map(encodeValue) } }
  if (typeof v === 'object') return { mapValue: { fields: encodeFields(v as Record<string, unknown>) } }
  throw new Error(`cannot encode ${typeof v}`)
}
export const encodeFields = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined).map(([k, v]) => [k, encodeValue(v)]))

export interface FakeFirestoreRest {
  hostPort: string
  port: number
  requests: Array<{ method: string; path: string; auth: string | undefined }>
  refused: Array<{ method: string; path: string }>
  /** Documents written through the opt-in writable mode. */
  writes: string[]
  data: Collections
  close(): Promise<void>
}

export async function startFakeFirestoreRest(projectId: string, data: Collections, opts: { writable?: boolean } = {}): Promise<FakeFirestoreRest> {
  const base = `/v1/projects/${projectId}/databases/(default)/documents`
  const requests: FakeFirestoreRest['requests'] = []
  const refused: FakeFirestoreRest['refused'] = []
  const writes: string[] = []
  const docName = (coll: string, id: string) => `projects/${projectId}/databases/(default)/documents/${coll}/${id}`
  const send = (res: http.ServerResponse, status: number, body: Json) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }

  const server = http.createServer((req, res) => {
    const url = decodeURIComponent(req.url ?? '')
    requests.push({ method: req.method ?? '', path: url, auth: req.headers.authorization })
    let body = ''
    req.on('data', c => { body += c })
    req.on('end', () => {
      if (req.method === 'GET' && url.startsWith(`${base}/`)) {
        const [coll, id, ...rest] = url.slice(base.length + 1).split('/')
        if (rest.length || !id) { refused.push({ method: 'GET', path: url }); return send(res, 400, { error: 'unsupported' }) }
        const doc = data[coll]?.[id]
        if (!doc) return send(res, 404, { error: { code: 404, status: 'NOT_FOUND' } })
        return send(res, 200, { name: docName(coll, id), fields: encodeFields(doc) as Json })
      }
      if (req.method === 'POST' && url === `${base}:runQuery`) {
        type FieldFilter = { fieldFilter: { field: { fieldPath: string }; op: string; value: { stringValue: string } } }
        const q = (JSON.parse(body) as { structuredQuery: {
          from: Array<{ collectionId: string }>
          where?: FieldFilter & { compositeFilter?: { filters: FieldFilter[] } }
          startAt?: { values?: Array<{ referenceValue?: string }> }
          limit?: number
        } }).structuredQuery
        const coll = q.from[0].collectionId
        const filters: FieldFilter[] = q.where?.compositeFilter ? q.where.compositeFilter.filters : q.where ? [q.where] : []
        let ids = Object.keys(data[coll] ?? {}).sort()
        ids = ids.filter(id => filters.every(f => f.fieldFilter.op === 'EQUAL' && data[coll][id][f.fieldFilter.field.fieldPath] === f.fieldFilter.value.stringValue))
        const after = q.startAt?.values?.[0]?.referenceValue as string | undefined
        if (after) { const a = after.split('/').pop()!; ids = ids.filter(id => id > a) }
        ids = ids.slice(0, q.limit ?? ids.length)
        const rows: Json = ids.length ? ids.map(id => ({ document: { name: docName(coll, id), fields: encodeFields(data[coll][id]) as Json }, readTime: '2026-11-18T00:00:00Z' })) : [{ readTime: '2026-11-18T00:00:00Z' }]
        return send(res, 200, rows)
      }
      // Opt-in (Phase 2C.4 importer tests): document PATCH and the emulator's reset endpoint.
      if (opts.writable && req.method === 'PATCH' && url.startsWith(`${base}/`)) {
        const [coll, id, ...rest] = url.slice(base.length + 1).split('/')
        if (!rest.length && id) {
          const fields = (JSON.parse(body) as { fields?: Record<string, Record<string, unknown>> }).fields ?? {}
          ;(data[coll] ??= {})[id] = decodeFields(fields)
          writes.push(`${coll}/${id}`)
          return send(res, 200, { name: docName(coll, id) })
        }
      }
      // RD-STORAGE Commit 1 — the seeder's reset deletes one inventory document at a time.
      if (opts.writable && req.method === 'DELETE' && url.startsWith(`${base}/`)) {
        const [coll, id, ...rest] = url.slice(base.length + 1).split('/')
        if (!rest.length && id && data[coll]) {
          delete data[coll][decodeURIComponent(id)]
          writes.push(`delete:${coll}/${decodeURIComponent(id)}`)
          return send(res, 200, {})
        }
      }
      if (opts.writable && req.method === 'DELETE' && url === `/emulator/v1/projects/${projectId}/databases/(default)/documents`) {
        for (const k of Object.keys(data)) delete data[k]
        return send(res, 200, {})
      }
      refused.push({ method: req.method ?? '', path: url })
      return send(res, 400, { error: 'unsupported by the fake emulator' })
    })
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()))
  const port = (server.address() as AddressInfo).port
  return {
    hostPort: `127.0.0.1:${port}`, port, requests, refused, data, writes,
    close: () => new Promise<void>(r => server.close(() => r())),
  }
}
