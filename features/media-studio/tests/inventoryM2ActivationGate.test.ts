// P2.3 WP-7 (M-2: A2 + D3) — ONE activation policy gates every route to a production R2 request, and the session never
// hands out a secret. OFFLINE: static import-tree checks and pure calls; the installed-guard proofs (recording stub, fake
// non-public DNS, real undici) live in inventoryR2Network.test.ts (child-process probes). Proven here:
//   • A2: AdapterNotApprovedError lives in a dependency-free leaf; productionActivation.ts imports ONLY that leaf; the
//     network guard's whole transitive import tree is node built-ins + pure inventory leaves (no application code, no
//     alias import, no cycle); the Firestore adapter re-exports the SAME class (instanceof unchanged);
//   • one source of truth: PRODUCTION_ACTIVATION is defined once, written nowhere, and the policy and the guard both
//     read it through assertProductionActivated — no flag, field or parameter can stand in for it;
//   • the policy: every approved R2 shape (request and TLS) passes every R2 rule and is then refused while locked;
//     malformed shapes keep their own reasons; Google/Firebase verdicts unchanged;
//   • D3: a sealed credential exposes no secret (accessors, enumeration, inspection, JSON); signR2Request signs only a
//     credential sealed by a session, only for a loopback double or the session account's own R2 host, never the
//     production host while locked; loopback signing works and the stand-in verifies it.

import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { inspect } from 'node:util'
import { builtinModules } from 'node:module'
import { AdapterNotApprovedError as LeafAdapterNotApprovedError } from '@/features/media-studio/inventory/adapterErrors'
import { AdapterNotApprovedError, createProductionFirestoreSource } from '@/features/media-studio/inventory/extraction/production/firestoreProductionAdapter'
import { PRODUCTION_ACTIVATION, ProductionNotActivatedError, assertProductionActivated } from '@/features/media-studio/inventory/productionActivation'
import { InventoryTripwireError } from '@/features/media-studio/inventory/inventoryGuards'
import { checkTlsTarget, evaluateProductionRequest, type GuardedRequest } from '@/features/media-studio/inventory/productionNetworkPolicy'
import { R2_EMPTY_PAYLOAD_SHA256, R2_REQUEST_HEADER_NAMES, checkR2TlsTarget, evaluateR2NetworkRequest, type R2NetworkTarget } from '@/features/media-studio/inventory/r2NetworkPolicy'
import { establishR2Session, revokeR2EndpointSigning, signR2Request, type R2SigningInput, type SealedR2Credential } from '@/features/media-studio/inventory/extraction/production/r2Session'
import { amzDateOf, buildR2SignedRequest, loopbackR2Endpoint } from '@/features/media-studio/inventory/extraction/production/r2S3Client'
import { expectedPrivateObjectKeys } from '@/features/media-studio/inventory/extraction/production/r2AccessPolicy'
import { mainWorld } from './helpers/extractionWorld'
import { asTestDouble, loopbackSigner, testDoubleSession } from './helpers/r2TestDouble'
import { ACCOUNT, HOST, PRIVATE_BUCKET, PUBLIC_BUCKET, REAL_FORMAT_PARENT_AKID, T0, bundle1, bundle2, createS3Double, firestoreComplete, leakedSecret } from './helpers/r2CredentialWorld'

/* eslint-disable @typescript-eslint/no-explicit-any */
const ROOT = process.cwd()
const INVENTORY = path.join(ROOT, 'features/media-studio/inventory')
const OTHER = 'fedcba9876543210fedcba9876543210'
const R2: R2NetworkTarget = Object.freeze({ environment: 'rehearsal', accountId: ACCOUNT, privateBucket: PRIVATE_BUCKET, publicBucket: PUBLIC_BUCKET })
const TARGET = { projectId: 'registerdesk-sim1', databaseId: '(default)', r2: R2 }
const NO_R2 = { projectId: 'registerdesk-sim1', databaseId: '(default)' }
const KEY = 'events/race-a-Ab12/photos/medium/00000001-c4c4-4c4c-8c4c-4c4c4c4c4c4c.jpg'
const LIST = `https://${HOST}/${PUBLIC_BUCKET}?list-type=2&encoding-type=url&prefix=&max-keys=1000`
const AUTH = `AWS4-HMAC-SHA256 Credential=SENTINELPROBEKEY0000000000000001/20261124/auto/s3/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date;x-amz-security-token, Signature=${'a'.repeat(64)}`
const greq = (url: string, o: Partial<GuardedRequest> = {}): GuardedRequest => ({ url, method: 'GET', redirect: 'manual', hasSignal: true, authorization: AUTH, hasAmzSecurityToken: true, hasBody: false, headerNames: [...R2_REQUEST_HEADER_NAMES], amzContentSha256: R2_EMPTY_PAYLOAD_SHA256, ...o })
const LOCKED = /^Production R2 access is not activated: production execution has not been approved/

// ─── static import tree ────────────────────────────────────────────────────────
const stripComments = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
/** Every module specifier a source names: static import / export-from, side-effect import, require(), dynamic import(). */
function specifiersOf(file: string): string[] {
  const code = stripComments(fs.readFileSync(file, 'utf8'))
  const out: string[] = []
  for (const m of code.matchAll(/^\s*(?:import|export)\b[^'";]*?\bfrom\s*['"]([^'"\n]+)['"]|^\s*import\s*['"]([^'"\n]+)['"]|\brequire\s*\(\s*['"]([^'"\n]+)['"]|\bimport\s*\(\s*['"]([^'"\n]+)['"]/gm)) out.push(m[1] ?? m[2] ?? m[3] ?? m[4])
  return out
}
const resolveTs = (from: string, spec: string) => { const p = path.resolve(path.dirname(from), spec); return fs.existsSync(`${p}.ts`) ? `${p}.ts` : path.join(p, 'index.ts') }
const BUILTINS = new Set(builtinModules)
/** The transitive tree from `entry`: { files (relative to inventory/), non-relative non-builtin specifiers, cycles }. */
function importTree(entry: string) {
  const files = new Set<string>(); const foreign: string[] = []; const cycles: string[] = []
  const visit = (file: string, stack: string[]) => {
    const rel = path.relative(INVENTORY, file).split(path.sep).join('/')
    if (stack.includes(rel)) { cycles.push([...stack, rel].join(' → ')); return }
    if (files.has(rel)) return
    files.add(rel)
    for (const s of specifiersOf(file)) {
      if (s.startsWith('node:') || BUILTINS.has(s)) continue
      if (s.startsWith('.')) visit(resolveTs(file, s), [...stack, rel])
      else foreign.push(`${rel}: ${s}`)
    }
  }
  visit(entry, [])
  return { files: [...files].sort(), foreign, cycles }
}

describe('M-2 · A2: the guard depends on the ONE activation policy with no cycle and no application import', () => {
  it('the network guard\'s whole transitive import tree is node built-ins plus six pure inventory leaves', () => {
    const t = importTree(path.join(INVENTORY, 'inventoryGuards.ts'))
    expect(t.files).toEqual(['adapterErrors.ts', 'extraction/production/productionAccessPolicy.ts', 'inventoryGuards.ts', 'productionActivation.ts', 'productionNetworkPolicy.ts', 'r2NetworkPolicy.ts', 'toolingRequirements.ts'])   // + RD-STORAGE Commit 1: the pure Node/project requirements leaf
    expect(t.foreign).toEqual([])                                                    // no '@/…' alias, no package
    expect(t.cycles).toEqual([])
    for (const f of t.files.filter(f => f !== 'inventoryGuards.ts')) {
      expect(stripComments(fs.readFileSync(path.join(INVENTORY, f), 'utf8')), f).not.toMatch(/process\.env|readFileSync|writeFileSync|\bfetch\(|globalThis/)
    }
  })
  it('productionActivation.ts has exactly ONE import — the dependency-free leaf; adapterErrors.ts imports nothing', () => {
    expect(specifiersOf(path.join(INVENTORY, 'productionActivation.ts'))).toEqual(['./adapterErrors'])
    expect(specifiersOf(path.join(INVENTORY, 'adapterErrors.ts'))).toEqual([])
  })
  it('the guard and the policy BOTH read activation through assertProductionActivated (imported from the activation module)', () => {
    for (const f of ['inventoryGuards.ts', 'productionNetworkPolicy.ts']) {
      const code = stripComments(fs.readFileSync(path.join(INVENTORY, f), 'utf8'))
      // M-1: imported under an alias and captured once at module load (the call sites use the captured constant)
      expect(code, f).toMatch(/import \{ assertProductionActivated as importedAssertProductionActivated \} from '\.\/productionActivation'/)
      expect(code, f).toMatch(/^const assertProductionActivated = importedAssertProductionActivated$/m)
      expect(code, f).toMatch(/assertProductionActivated\('/)
      expect(code, f).not.toMatch(/PRODUCTION_ACTIVATION/)                          // never a copy of the constant
    }
  })
  it('the error class is ONE class: the Firestore adapter re-exports the leaf\'s class; every lock error is still an instance', () => {
    expect(AdapterNotApprovedError).toBe(LeafAdapterNotApprovedError)
    const e = new ProductionNotActivatedError('x')
    expect(e).toBeInstanceOf(LeafAdapterNotApprovedError)
    expect(e).toBeInstanceOf(AdapterNotApprovedError)
    expect(() => assertProductionActivated('x')).toThrow(LeafAdapterNotApprovedError)
    expect(() => (createProductionFirestoreSource as any)({ projectId: 'registerdesk-sim1', databaseId: '(default)', approvedPrincipal: 'x' })).toThrow(LeafAdapterNotApprovedError)
    expect(new LeafAdapterNotApprovedError('The thing').message).toBe('The thing is a non-executable design placeholder and has not been approved (RD-STORAGE-08)')
    expect(new LeafAdapterNotApprovedError('x').name).toBe('AdapterNotApprovedError')
  })
})

describe('M-2 · exactly one activation source of truth', () => {
  const sources = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap(d => d.isDirectory() ? sources(path.join(dir, d.name)) : d.name.endsWith('.ts') ? [path.join(dir, d.name)] : [])
  const app = [...sources(INVENTORY), path.join(ROOT, 'scripts/inventory-extract.ts')]
  it('PRODUCTION_ACTIVATION is defined once, frozen, locked — and no application module writes, copies or shadows it', () => {
    expect(PRODUCTION_ACTIVATION).toEqual({ approved: false, approvalRef: null })
    expect(Object.isFrozen(PRODUCTION_ACTIVATION)).toBe(true)
    const defs = app.filter(f => /PRODUCTION_ACTIVATION\s*=/.test(stripComments(fs.readFileSync(f, 'utf8'))))
    expect(defs.map(f => path.basename(f))).toEqual(['productionActivation.ts'])
    for (const f of app) {
      const code = stripComments(fs.readFileSync(f, 'utf8'))
      if (path.basename(f) === 'productionActivation.ts') continue
      expect(code, f).not.toMatch(/PRODUCTION_ACTIVATION/)                          // read only through assertProductionActivated
      // (a name that only ENDS in …ProductionActivated — the captured assertProductionActivated — is not a flag)
      expect(code, f).not.toMatch(/(?<![A-Za-z])(?:r2|production)Activated\s*[:=]|activated\s*:\s*true|ACTIVAT\w*\s*=\s*true|process\.env\.\w*ACTIVAT/i)
    }
  })
  it('no request field, target field or extra argument can stand in for activation', () => {
    const extra = { activated: true, r2Activated: true, approved: true, approvalRef: 'x' } as any
    expect(evaluateProductionRequest({ ...greq(LIST), ...extra }, TARGET)).toMatchObject({ ok: false })
    expect((evaluateProductionRequest as any)(greq(LIST), TARGET, true)).toMatchObject({ ok: false, reason: expect.stringMatching(LOCKED) })
    expect((checkTlsTarget as any)({ host: HOST, servername: HOST, port: 443, ...extra }, TARGET, true)).not.toBeNull()
    expect((checkTlsTarget as any)({ host: HOST, servername: HOST, port: 443 }, { ...TARGET, ...extra })).not.toBeNull()
  })
})

describe('M-2 · the guard policy: approved R2 shapes pass every rule, then the activation lock refuses (pure)', () => {
  it('requests: every approved R2 shape is refused ONLY by the lock; malformed ones keep their own reasons', () => {
    const approved: Array<[string, Partial<GuardedRequest>]> = [
      [LIST, {}], [`${LIST}&continuation-token=abc%2B%2F%3D`, {}],
      [`https://${HOST}/${PRIVATE_BUCKET}/${KEY}`, { method: 'HEAD' }], [`https://${HOST}/${PUBLIC_BUCKET}/${KEY}`, { method: 'HEAD' }], [`https://${HOST}:443/${PUBLIC_BUCKET}/${KEY}`, { method: 'HEAD' }],
    ]
    for (const [u, o] of approved) {
      const g = greq(u, o)
      expect(evaluateR2NetworkRequest({ url: g.url, method: g.method, redirect: g.redirect, hasSignal: g.hasSignal, authorization: g.authorization, hasSecurityToken: true, hasBody: false, headerNames: g.headerNames ?? [], contentSha256: R2_EMPTY_PAYLOAD_SHA256 }, R2), u).toMatchObject({ ok: true })
      expect(evaluateProductionRequest(g, TARGET), u).toEqual({ ok: false, reason: expect.stringMatching(LOCKED) })
    }
    for (const [label, g, msg] of [
      ['GetObject', greq(`https://${HOST}/${PUBLIC_BUCKET}/${KEY}`), /./],
      ['PUT', greq(`https://${HOST}/${PUBLIC_BUCKET}/${KEY}`, { method: 'PUT', hasBody: true }), /./],
      ['an extra header', greq(LIST, { headerNames: [...R2_REQUEST_HEADER_NAMES, 'x-exfil'] }), /exactly the four signed headers/],
      ['no signal', greq(LIST, { hasSignal: false }), /./],
      ['another account', greq(LIST.replace(ACCOUNT, OTHER)), /only to the approved R2 host/],
      ['a Google token', greq(LIST, { authorization: 'Bearer ya29.x' }), /Google access token/],
    ] as const) {
      const v = evaluateProductionRequest(g, TARGET)
      expect(v.ok, label).toBe(false)
      if (!v.ok) { expect(v.reason, label).toMatch(msg); expect(v.reason, label).not.toMatch(/not activated/) }
    }
  })
  it('TLS: the approved R2 TLS shape is refused only by the lock; each TLS rule still reports its own reason', () => {
    expect(checkR2TlsTarget({ host: HOST, servername: HOST, port: 443 }, R2)).toBeNull()
    expect(checkTlsTarget({ host: HOST, servername: HOST, port: 443 }, TARGET)).toMatch(LOCKED)
    for (const o of [{ host: HOST, servername: 'evil.example', port: 443 }, { host: HOST, servername: HOST, port: 444 }, { host: HOST, servername: HOST, port: 443, rejectUnauthorized: false }]) {
      expect(checkTlsTarget(o, TARGET), JSON.stringify(o)).not.toMatch(/not activated/)
      expect(checkTlsTarget(o, TARGET), JSON.stringify(o)).not.toBeNull()
    }
  })
  it('Google/Firebase verdicts are unchanged (and never touched by the lock)', () => {
    const root = 'https://firestore.googleapis.com/v1/projects/registerdesk-sim1/databases/(default)'
    const g = greq(root, { authorization: 'Bearer ya29.x', hasAmzSecurityToken: false, headerNames: ['authorization'], amzContentSha256: null })
    expect(evaluateProductionRequest(g, TARGET)).toMatchObject({ ok: true, host: 'firestore.googleapis.com' })
    expect(evaluateProductionRequest(g, NO_R2)).toEqual(evaluateProductionRequest(g, TARGET))
    for (const h of ['firestore.googleapis.com', 'oauth2.googleapis.com', 'cloudresourcemanager.googleapis.com']) expect(checkTlsTarget({ host: h, servername: h, port: 443 }, TARGET), h).toBeNull()
  })
})

describe('M-2 · D3: the sealed signer — no secret ever leaves the session', () => {
  /** F-2: two fixture key formats (SENTINEL… and `realFormat` 32-hex) — BOTH are ordinary sessions: no key-id classification. */
  async function world(o: { realFormat?: boolean } = {}) {
    const w = mainWorld()
    const d = await firestoreComplete(w)
    const b1 = bundle1(d, o.realFormat ? { parentAkid: REAL_FORMAT_PARENT_AKID } : {})
    const session = establishR2Session({ blob: b1.text, environment: 'rehearsal', dataset: d, nowMs: T0 + 1000, expected: R2 })
    const keys = expectedPrivateObjectKeys(d)
    return { w, d, b1, session, keys }
  }
  const sig = (host: string, path: string, o: Partial<R2SigningInput> = {}): R2SigningInput => ({ host, method: 'HEAD', path, query: [], amzDate: amzDateOf(T0 + 2000), ...o })

  it('a sealed credential has no secret accessor, and no enumeration, inspection, JSON or coercion reveals a secret', async () => {
    const { session, b1 } = await world()
    const raws = Object.values(b1.blob.credentials as Record<string, { accessKeyId: string; secretAccessKey: string; sessionToken: string }>)
    for (const role of ['list', 'privateHead'] as const) {
      const c = session.credential(role)!
      for (const k of ['accessKeyId', 'secretAccessKey', 'sessionToken']) { expect(k in c, k).toBe(false); expect((c as any)[k], k).toBeUndefined() }
      expect(Object.keys(c).sort()).toEqual(['bucket', 'role', 'toJSON', 'toString'])
      expect(Object.getPrototypeOf(c)).toBe(Object.prototype)
      expect(Object.isFrozen(c)).toBe(true)
      const own = Reflect.ownKeys(c).map(k => (c as any)[k]).map(v => (typeof v === 'function' ? String(v.call(c)) : String(v)))
      const renders = [String(c), `${c}`, JSON.stringify(c), JSON.stringify({ c }), inspect(c, { showHidden: true, depth: 8 }), inspect(session, { showHidden: true, depth: 8 }), JSON.stringify(session), ...own,
        JSON.stringify(Object.getOwnPropertyDescriptors(c), (_k, v) => (typeof v === 'function' ? String(v) : v))]
      for (const r of renders) {
        expect(leakedSecret(r), r.slice(0, 80)).toBeNull()
        for (const raw of raws) for (const v of [raw.secretAccessKey, raw.sessionToken]) expect(r.includes(v)).toBe(false)
      }
    }
  })
  it('signs ONLY a credential sealed by a session: a forged object, a copy, a prototype child or a non-object is refused', async () => {
    const { session, keys } = await world()
    const c = session.credential('privateHead')!
    const ok = sig('127.0.0.1:9', `/${PRIVATE_BUCKET}/${keys[0]}`)
    for (const [label, forged] of [
      ['a forged object', { role: 'privateHead', bucket: PRIVATE_BUCKET }], ['a copy', { ...c }], ['a prototype child', Object.create(c)],
      ['null', null], ['a string', 'privateHead'], ['a proxy', new Proxy(c, {})],
    ] as const) {
      expect(() => signR2Request(forged as unknown as SealedR2Credential, ok), label).toThrow(InventoryTripwireError)
      expect(() => signR2Request(forged as unknown as SealedR2Credential, ok), label).toThrow(/not sealed by an R2 session/)
    }
  })
  it('F-2: EVERY session (whatever its key id looks like) signs ONLY its account\'s exact R2 host — refused while locked', async () => {
    for (const realFormat of [false, true]) {
      const { session, keys } = await world({ realFormat })
      expect('transport' in session, 'no transport classification').toBe(false)
      const c = session.credential('privateHead')!
      const p = `/${PRIVATE_BUCKET}/${keys[0]}`
      expect(() => signR2Request(c, sig(HOST, p))).toThrow(ProductionNotActivatedError)
      expect(() => signR2Request(c, sig(HOST, p))).toThrow(/^Production R2 signing is not activated/)
      // loopback, localhost and IPv6 loopback are refused UNCONDITIONALLY, like every other host but the account's own
      for (const h of ['127.0.0.1:9', 'localhost:9000', '[::1]:9', '127.0.0.1', 'localhost', `${OTHER}.r2.cloudflarestorage.com`, `${HOST}:443`, HOST.toUpperCase(), `${HOST}.`, `${ACCOUNT}.eu.r2.cloudflarestorage.com`, `${PRIVATE_BUCKET}.${HOST}`, 'pub-0123.r2.dev', 'evil.example', '10.0.0.9', ' 127.0.0.1:9', '', undefined]) {
        expect(() => signR2Request(c, sig(h as string, p)), `${realFormat} ${String(h)}`).toThrow(/signs only for its own account's R2 endpoint \(never loopback or any other host\)/)
      }
    }
  })
  it('F-2: a TEST-DOUBLE session (revoked) never signs, not even its account\'s host; revoking twice is harmless; forged sessions are refused', async () => {
    const { session, keys } = await world()
    const c = session.credential('privateHead')!
    revokeR2EndpointSigning(session)
    expect(() => revokeR2EndpointSigning(session)).not.toThrow()                     // idempotent
    for (const h of [HOST, '127.0.0.1:9', 'evil.example']) expect(() => signR2Request(c, sig(h, `/${PRIVATE_BUCKET}/${keys[0]}`)), h).toThrow(/endpoint signing was revoked for this session/)
    for (const forged of [{ ...session }, Object.create(session), new Proxy(session, {}), {}, null]) expect(() => revokeR2EndpointSigning(forged as never)).toThrow(/only a session established by establishR2Session can be revoked/)
    // the helper does the same: verified like a real session, then revoked
    const d = await world()
    const t = testDoubleSession({ blob: d.b1.text, environment: 'rehearsal', dataset: d.d, nowMs: T0 + 1000, expected: R2 })
    expect(() => signR2Request(t.credential('list')!, sig(HOST, `/${PUBLIC_BUCKET}`, { method: 'GET' }))).toThrow(/revoked/)
  })
  it('signs only HEAD/GET and a well-formed request (refused before any HMAC)', async () => {
    const { session, keys } = await world()
    const c = session.credential('privateHead')!
    for (const m of ['PUT', 'DELETE', 'POST', 'head']) expect(() => signR2Request(c, sig(HOST, `/${PRIVATE_BUCKET}/${keys[0]}`, { method: m as any })), m).toThrow(/only HEAD and GET/)
    for (const p of [`${PRIVATE_BUCKET}/${keys[0]}`, '', undefined]) expect(() => signR2Request(c, sig(HOST, p as string)), String(p)).toThrow(/malformed/)
    expect(() => signR2Request(c, sig(HOST, `/${PRIVATE_BUCKET}/${keys[0]}`, { query: 'list-type=2' as any }))).toThrow(/malformed/)
    expect(() => signR2Request(c, null as any)).toThrow(/malformed/)
  })
  it('F-2: loopback requests are signed ONLY by the test double\'s own signer (its own fixture secrets); the stand-in verifies them', async () => {
    const { session, keys, w, b1 } = await world()
    const double = createS3Double(w.r2)
    const c = asTestDouble(session).credential('privateHead')!                        // F-2: a test double (revoked)
    const sign = loopbackSigner([b1])
    // the builder: no signer → refused; with the signer → the four allow-listed headers, verified by the stand-in
    expect(() => buildR2SignedRequest({ endpoint: loopbackR2Endpoint('127.0.0.1:9'), method: 'HEAD', bucket: PRIVATE_BUCKET, key: keys[0], query: [], credential: c, nowMs: T0 + 2000 })).toThrow(/signed only by the signer its target supplies/)
    const built = buildR2SignedRequest({ endpoint: loopbackR2Endpoint('127.0.0.1:9'), method: 'HEAD', bucket: PRIVATE_BUCKET, key: keys[0], query: [], credential: c, nowMs: T0 + 2000, loopbackSigner: sign })
    expect(Object.keys(built.headers).sort()).toEqual([...R2_REQUEST_HEADER_NAMES])
    expect(built.headers['x-amz-content-sha256']).toBe(R2_EMPTY_PAYLOAD_SHA256)
    const res = await double.fetchImpl(`http://127.0.0.1:9/${PRIVATE_BUCKET}/${keys[0]}`, { method: 'HEAD', headers: built.headers, redirect: 'manual' })
    expect(res.status).toBe(200)
    expect(double.signatureFailures).toEqual([])
    // the signer refuses every other host (the real R2 host included), another loopback port, and a role/bucket it did not mint
    for (const h of [HOST, '127.0.0.1:10', 'localhost:9', '[::1]:9']) expect(() => sign({ role: 'privateHead', bucket: PRIVATE_BUCKET, host: h, method: 'HEAD', path: `/${PRIVATE_BUCKET}/${keys[0]}`, query: [], amzDate: amzDateOf(T0 + 2000) }), h).toThrow(/signs only for its own loopback endpoint/)
    expect(() => sign({ role: 'publicHead', bucket: PUBLIC_BUCKET, host: '127.0.0.1:9', method: 'HEAD', path: `/${PUBLIC_BUCKET}/x`, query: [], amzDate: amzDateOf(T0 + 2000) })).toThrow(/did not mint a credential for this role and bucket/)
    expect(() => sign({ role: 'privateHead', bucket: PUBLIC_BUCKET, host: '127.0.0.1:9', method: 'HEAD', path: `/${PUBLIC_BUCKET}/x`, query: [], amzDate: amzDateOf(T0 + 2000) })).toThrow(/did not mint a credential for this role and bucket/)
    // a production endpoint never takes a loopback signer
    expect(() => loopbackSigner([b1], HOST)).toThrow(/exact loopback host:port/)
  })
  it('F-2: credential B installed later is sealed the same way — and stays revoked when installed AFTER a revocation', async () => {
    const { session, w } = await world()
    const pubKeys = w.r2.public.map(o => o.key).filter(k => k.startsWith('events/')).slice(0, 2)
    session.installPublicHead({ blob: bundle2(pubKeys).text, approvedKeys: pubKeys, nowMs: T0 + 1500 })
    const c = session.credential('publicHead')!
    for (const k of ['accessKeyId', 'secretAccessKey', 'sessionToken']) expect(k in c, k).toBe(false)
    expect(() => signR2Request(c, sig(HOST, `/${PUBLIC_BUCKET}/${pubKeys[0]}`))).toThrow(ProductionNotActivatedError)
    expect(() => signR2Request(c, sig('127.0.0.1:9', `/${PUBLIC_BUCKET}/${pubKeys[0]}`))).toThrow(/never loopback or any other host/)
    const t = await world()
    revokeR2EndpointSigning(t.session)
    t.session.installPublicHead({ blob: bundle2(pubKeys).text, approvedKeys: pubKeys, nowMs: T0 + 1500 })
    expect(() => signR2Request(t.session.credential('publicHead')!, sig(HOST, `/${PUBLIC_BUCKET}/${pubKeys[0]}`))).toThrow(/revoked/)
  })
  it('production stays locked', () => {
    expect(PRODUCTION_ACTIVATION).toEqual({ approved: false, approvalRef: null })
  })
})
