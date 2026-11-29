// P2.3 WP-1 — SAFE decoding of Firestore REST values, and the server-side MASK check. Pure: no I/O.
//
// Strict where the emulator decoder (emulatorFirestore.ts) is lenient:
//   • a Value must carry EXACTLY one known kind; integers must be safe; doubles must be finite; timestamps must be
//     RFC 3339; references must point into the SAME project and database — anything else is a decode error
//     (FirestoreDecodeError, code INVALID_RESPONSE). Nothing is silently coerced, truncated or dropped.
//   • map keys are set as OWN properties (a "__proto__" key can never change a prototype);
//   • nesting depth ≤ 32 and entries per map/array ≤ 10,000;
//   • bytes, geo points and unknown kinds decode to an INERT MARKER: a frozen, EMPTY array branded with a
//     module-private Symbol. No Firestore data can carry that Symbol (no collision), it holds no content, and — being
//     neither a string, a number, a boolean nor a plain object — every extractor projection rejects it with
//     INVALID_FIELD_VALUE (a map position checks isObj, which excludes arrays).
//   • assertFieldsWithinMask: every field the server returned must lie inside the requested mask, so a server that
//     ignored the mask is never silently accepted (a tripwire — the response is discarded, nothing is recorded).

import { InventoryTripwireError } from '../../inventoryGuards'

export const REST_DECODE_LIMITS = Object.freeze({ maxDepth: 32, maxEntries: 10_000 })

/** A malformed or out-of-contract response. Non-transient (WP-8): never retried. Never echoes values. */
export class FirestoreDecodeError extends Error {
  readonly code = 'INVALID_RESPONSE' as const
  constructor(message: string) { super(message); this.name = 'FirestoreDecodeError' }
}

// ─── the inert marker ──────────────────────────────────────────────────────────

const UNSUPPORTED = Symbol('registerdesk.inventory.unsupportedFirestoreValue')
export type UnsupportedFirestoreKind = 'bytesValue' | 'geoPointValue' | 'unknown'
export type UnsupportedFirestoreValue = readonly never[] & { readonly [UNSUPPORTED]: UnsupportedFirestoreKind }

function unsupported(kind: UnsupportedFirestoreKind): UnsupportedFirestoreValue {
  const m: unknown[] = []
  Object.defineProperty(m, UNSUPPORTED, { value: kind, enumerable: false })
  return Object.freeze(m) as unknown as UnsupportedFirestoreValue
}
export function isUnsupportedFirestoreValue(v: unknown): v is UnsupportedFirestoreValue {
  return Array.isArray(v) && typeof (v as unknown as Record<symbol, unknown>)[UNSUPPORTED] === 'string'
}
export function unsupportedFirestoreKind(v: unknown): UnsupportedFirestoreKind | null {
  return isUnsupportedFirestoreValue(v) ? v[UNSUPPORTED] : null
}

// ─── decoding ──────────────────────────────────────────────────────────────────

export interface DecodeContext { projectId: string; databaseId: string }
type Obj = Record<string, unknown>
const isPlainObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype
const KINDS = new Set(['nullValue', 'booleanValue', 'integerValue', 'doubleValue', 'timestampValue', 'stringValue', 'bytesValue', 'referenceValue', 'geoPointValue', 'arrayValue', 'mapValue'])
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/
const INT = /^-?\d{1,20}$/
const REF_SEGMENT = /^[^/\s]{1,700}$/
const fail = (m: string): never => { throw new FirestoreDecodeError(`Firestore response: ${m}`) }

/** Sets an OWN, enumerable property — "__proto__" and friends become ordinary keys, never a prototype change. */
function setOwn(o: Obj, k: string, v: unknown): void {
  Object.defineProperty(o, k, { value: v, enumerable: true, writable: true, configurable: true })
}

export function decodeRestValue(v: unknown, ctx: DecodeContext, depth = 0): unknown {
  if (depth > REST_DECODE_LIMITS.maxDepth) fail('nesting is too deep')
  if (!isPlainObj(v)) fail('a value is not an object')
  const keys = Object.keys(v as Obj)
  if (keys.length !== 1) fail('a value must carry exactly one kind')
  const kind = keys[0]
  const x = (v as Obj)[kind]
  if (!KINDS.has(kind)) return unsupported('unknown')
  switch (kind) {
    case 'nullValue': if (x !== null && x !== 'NULL_VALUE') fail('invalid null'); return null
    case 'booleanValue': if (typeof x !== 'boolean') fail('invalid boolean'); return x
    case 'stringValue': if (typeof x !== 'string') fail('invalid string'); return x
    case 'integerValue': {
      const n = typeof x === 'number' ? x : typeof x === 'string' && INT.test(x) ? Number(x) : Number.NaN
      if (!Number.isSafeInteger(n)) fail('an integer is outside the safe range')
      return n
    }
    case 'doubleValue': {
      const n = typeof x === 'number' ? x : Number.NaN                    // "NaN" / "Infinity" strings are refused
      if (!Number.isFinite(n)) fail('a double is not finite')
      return n
    }
    case 'timestampValue': {
      if (typeof x !== 'string' || !RFC3339.test(x)) fail('invalid timestamp')
      const ms = Date.parse(x as string)
      if (!Number.isFinite(ms)) fail('invalid timestamp')
      return ms
    }
    case 'referenceValue': {
      const prefix = `projects/${ctx.projectId}/databases/${ctx.databaseId}/documents/`
      if (typeof x !== 'string' || !x.startsWith(prefix)) fail('a reference points outside this project and database')
      const rest = (x as string).slice(prefix.length).split('/')
      if (rest.length < 2 || rest.length % 2 !== 0 || !rest.every(s => REF_SEGMENT.test(s) && s !== '.' && s !== '..')) fail('invalid reference')
      return rest.join('/')
    }
    case 'bytesValue': return unsupported('bytesValue')
    case 'geoPointValue': return unsupported('geoPointValue')
    case 'arrayValue': {
      if (!isPlainObj(x)) fail('invalid array')
      const values = (x as Obj).values ?? []
      if (!Array.isArray(values)) fail('invalid array')
      if ((values as unknown[]).length > REST_DECODE_LIMITS.maxEntries) fail('an array has too many entries')
      return (values as unknown[]).map(e => decodeRestValue(e, ctx, depth + 1))
    }
    case 'mapValue': {
      if (!isPlainObj(x)) fail('invalid map')
      return decodeRestFields((x as Obj).fields ?? {}, ctx, depth + 1)
    }
  }
  return fail('unreachable')
}

/** A document's (or map's) `fields`. Keys become own properties; size and depth are bounded. */
export function decodeRestFields(fields: unknown, ctx: DecodeContext, depth = 0): Obj {
  if (depth > REST_DECODE_LIMITS.maxDepth) fail('nesting is too deep')
  if (!isPlainObj(fields)) fail('fields are not an object')
  const entries = Object.entries(fields as Obj)
  if (entries.length > REST_DECODE_LIMITS.maxEntries) fail('a map has too many entries')
  const out: Obj = {}
  for (const [k, v] of entries) setOwn(out, k, decodeRestValue(v, ctx, depth))
  return out
}

// ─── the server-side mask check ────────────────────────────────────────────────

type MaskTrie = Map<string, MaskTrie | true>
const FIELD_PATH = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/

export function maskTrie(mask: readonly string[]): MaskTrie {
  if (!Array.isArray(mask) || mask.length === 0) throw new InventoryTripwireError('a field mask is mandatory')
  const root: MaskTrie = new Map()
  for (const p of mask) {
    if (typeof p !== 'string' || !FIELD_PATH.test(p)) throw new InventoryTripwireError('a field mask path is not a simple field path')
    const segs = p.split('.')
    let node = root
    segs.forEach((s, i) => {
      const cur = node.get(s)
      if (cur === true) return                                            // a parent already covers the subtree
      if (i === segs.length - 1) { node.set(s, true); return }
      const next: MaskTrie = cur ?? new Map()
      node.set(s, next)
      node = next
    })
  }
  return root
}

/** Every returned field (REST `fields`, before decoding) must lie inside the mask; otherwise a tripwire. */
export function assertFieldsWithinMask(fields: unknown, mask: readonly string[]): void {
  const walk = (f: unknown, node: MaskTrie) => {
    if (f === undefined) return
    if (!isPlainObj(f)) throw new InventoryTripwireError('the server returned malformed fields')
    for (const [k, v] of Object.entries(f)) {
      const n = node.get(k)
      if (n === undefined) throw new InventoryTripwireError('the server returned a field outside the requested mask')
      if (n === true) continue
      const inner = isPlainObj(v) && isPlainObj((v as Obj).mapValue) ? ((v as Obj).mapValue as Obj).fields : null
      if (inner === null) throw new InventoryTripwireError('the server returned a field outside the requested mask')
      walk(inner, n)
    }
  }
  walk(fields, maskTrie(mask))
}
