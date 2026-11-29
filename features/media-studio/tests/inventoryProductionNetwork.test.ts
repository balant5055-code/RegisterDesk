// P2.3 WP-3 — the production network guard and the Cloud Shell environment profile. OFFLINE: pure policy tests, a fake
// resolver for the guarded lookup, and a CHILD-PROCESS probe (fixtures/productionGuardProbe.ts) that installs the real
// guard over a recording stub fetch and a fake non-public resolver — so no request ever reaches a real service.
// Proven here: approved requests pass ONLY on their purpose rows; every other host / protocol / port / method / path /
// project / query / redirect / signal / option is refused before a connection; the REAL undici fetch (captured before
// the guard) cannot bypass it (TLS host checks + the connection's own DNS admitting only public addresses); raw TLS,
// plain TCP/HTTP, http2, global DNS, UDP, child processes and workers are refused; one install only; production stays
// locked (PRODUCTION_ACTIVATION.approved === false) and no environment variable or flag can select it.

import { beforeAll, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { InventoryTripwireError, createGuardedLookup } from '@/features/media-studio/inventory/inventoryGuards'
import {
  PRODUCTION_NETWORK_HOSTS, checkTlsTarget, evaluateProductionRequest, isPublicAddress, validateNetworkTarget, type GuardedRequest,
} from '@/features/media-studio/inventory/productionNetworkPolicy'
import { checkCloudShellEnvironment } from '@/features/media-studio/inventory/cloudShellEnvironment'
import { PRODUCTION_ACTIVATION, ProductionNotActivatedError, assertProductionActivated } from '@/features/media-studio/inventory/productionActivation'
import { INVENTORY_FIRESTORE_HOSTS } from '@/features/media-studio/inventory/extraction/production/productionAccessPolicy'
import { AdapterNotApprovedError, createProductionFirestoreCounter, createProductionFirestoreSource } from '@/features/media-studio/inventory/extraction/production/firestoreProductionAdapter'
import { createProductionR2Source } from '@/features/media-studio/inventory/extraction/production/r2ProductionAdapter'
import { createFirestoreRestReaders } from '@/features/media-studio/inventory/extraction/production/firestoreRestClient'
import { createIdentityEvidenceClient } from '@/features/media-studio/inventory/extraction/production/identityEvidence'
import { runInventoryCli } from './helpers/integrityTestKey'
import { inventoryNodeSupported as nodeSupportedForGuards } from '@/features/media-studio/inventory/inventoryGuards'
// RD-STORAGE Commit 1 — the guard refuses to install on Node < 22.15 (module.registerHooks); skip, do not fail.
const NODE_OK = nodeSupportedForGuards()

/* eslint-disable @typescript-eslint/no-explicit-any */
const P = 'registerdesk-sim1'
const T = { projectId: P, databaseId: '(default)' }
const ROOT = `https://firestore.googleapis.com/v1/projects/${P}/databases/(default)`
const IAM = `https://cloudresourcemanager.googleapis.com/v1/projects/${P}:testIamPermissions`
const req = (url: string, over: Partial<GuardedRequest> = {}): GuardedRequest => ({ url, method: 'GET', redirect: 'manual', hasSignal: true, authorization: null, ...over })
const verdict = (r: GuardedRequest) => evaluateProductionRequest(r, T)
const reason = (r: GuardedRequest) => { const v = verdict(r); return v.ok ? 'ALLOWED' : v.reason }

// ═══ 1. the request policy ════════════════════════════════════════════════════
describe.skipIf(!NODE_OK)('WP-3 · production request policy (derived from O-4, never wider)', () => {
  it('exactly the three O-4 hosts', () => {
    expect([...PRODUCTION_NETWORK_HOSTS].sort()).toEqual([...INVENTORY_FIRESTORE_HOSTS].sort())
    expect(PRODUCTION_NETWORK_HOSTS).not.toContain('iamcredentials.googleapis.com')
  })
  it('each purpose row is accepted with its exact method', () => {
    const ok: Array<[GuardedRequest, string]> = [
      [req(ROOT), 'database metadata'],
      [req(`${ROOT}/documents/events/race-a-Ab12?mask.fieldPaths=uid&mask.fieldPaths=draftId`), 'document get (masked)'],
      [req(`${ROOT}/documents/system/businessConfiguration?mask.fieldPaths=mediaStudio.publicGalleryEnabled`), 'document get (masked)'],
      [req(`${ROOT}/documents/mediaSettings/u%40x?mask.fieldPaths=eventLimitOverrides`), 'document get (masked)'],
      [req(`${ROOT}/documents:runQuery`, { method: 'POST' }), 'runQuery'],
      [req(`${ROOT}/documents:runAggregationQuery`, { method: 'post' }), 'runAggregationQuery'],
      [req('https://oauth2.googleapis.com/tokeninfo', { method: 'POST' }), 'tokeninfo'],
      [req(IAM, { method: 'POST', authorization: 'Bearer ya29.x' }), 'testIamPermissions'],
      [req(`${ROOT.replace('googleapis.com', 'googleapis.com:443')}`), 'database metadata'],
    ]
    for (const [r, purpose] of ok) expect(verdict(r), r.url).toEqual({ ok: true, host: new URL(r.url).hostname, purpose })
  })
  it.each([
    // hosts and authority forms
    ['www.googleapis.com', req('https://www.googleapis.com/v1/x'), /not on the approved/],
    ['iamcredentials', req('https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/x:generateAccessToken', { method: 'POST' }), /not on the approved/],
    ['mtls endpoint', req(ROOT.replace('firestore.googleapis.com', 'firestore.mtls.googleapis.com')), /not on the approved/],
    ['regional endpoint', req(ROOT.replace('firestore.googleapis.com', 'us-firestore.googleapis.com')), /not on the approved/],
    ['private.googleapis.com', req('https://private.googleapis.com/'), /not on the approved/],
    ['restricted.googleapis.com', req('https://restricted.googleapis.com/'), /not on the approved/],
    ['metadata.google.internal', req('https://metadata.google.internal/computeMetadata/v1/'), /not on the approved/],
    ['metadata IP', req('https://169.254.169.254/'), /not on the approved/],
    ['loopback IP', req('https://127.0.0.1/'), /not on the approved/],
    ['localhost', req('https://localhost/'), /not on the approved/],
    ['IPv6 literal', req('https://[::1]/'), /not on the approved/],
    ['uppercase host', req(ROOT.replace('firestore', 'FIRESTORE')), /written exactly/],
    ['trailing dot', req(ROOT.replace('googleapis.com', 'googleapis.com.')), /not on the approved/],
    ['user info', req(ROOT.replace('https://', 'https://user:pw@')), /credentials in the URL/],
    ['fragment', req(`${ROOT}#x`), /fragment/],
    // protocol and port
    ['http', req(ROOT.replace('https:', 'http:')), /only https/],
    ['ws', req(ROOT.replace('https:', 'wss:')), /only https/],
    ['port 80', req(ROOT.replace('googleapis.com', 'googleapis.com:80')), /port 443/],
    ['port 8443', req(ROOT.replace('googleapis.com', 'googleapis.com:8443')), /port 443/],
    ['port 444', req(ROOT.replace('googleapis.com', 'googleapis.com:444')), /port 443/],
    // methods and paths
    ['DELETE a document', req(`${ROOT}/documents/events/a?mask.fieldPaths=uid`, { method: 'DELETE' }), /not an approved request/],
    ['PATCH a document', req(`${ROOT}/documents/events/a?mask.fieldPaths=uid`, { method: 'PATCH' }), /not an approved request/],
    ['PUT', req(ROOT, { method: 'PUT' }), /not an approved request/],
    ['GET runQuery', req(`${ROOT}/documents:runQuery`), /not an approved request/],
    ['POST metadata', req(ROOT, { method: 'POST' }), /not an approved request/],
    [':commit', req(`${ROOT}/documents:commit`, { method: 'POST' }), /not an approved request/],
    [':batchWrite', req(`${ROOT}/documents:batchWrite`, { method: 'POST' }), /not an approved request/],
    [':beginTransaction', req(`${ROOT}/documents:beginTransaction`, { method: 'POST' }), /not an approved request/],
    [':listDocuments (collection GET)', req(`${ROOT}/documents/mediaAssets`), /not an approved request/],
    ['another collection', req(`${ROOT}/documents/registrations/r1?mask.fieldPaths=x`), /not an approved request/],
    ['a sub-collection', req(`${ROOT}/documents/events/a/sub/b?mask.fieldPaths=x`), /not an approved request/],
    ['v1beta1', req(ROOT.replace('/v1/', '/v1beta1/')), /not an approved request/],
    ['indexes admin', req(`${ROOT}/collectionGroups/x/indexes`), /not an approved request/],
    ['dot segments', req(`${ROOT}/documents/events/../events/a?mask.fieldPaths=uid`), /dot segments/],
    ['encoded slash in an id', req(`${ROOT}/documents/events/a%2Fb?mask.fieldPaths=uid`), /not an approved request/],
    // the URL parser itself treats %2E%2E as a dot segment, so the raw/normalized path check refuses it first
    ['an encoded dot-dot id', req(`${ROOT}/documents/events/%2E%2E?mask.fieldPaths=uid`), /dot segments|not an approved request/],
    ['GET tokeninfo (token in URL)', req('https://oauth2.googleapis.com/tokeninfo?access_token=x'), /not an approved request/],
    ['tokeninfo with a query', req('https://oauth2.googleapis.com/tokeninfo?x=1', { method: 'POST' }), /must not carry a query/],
    // project / database pinning
    ['another project (Firestore)', req(ROOT.replace(P, 'registerdesk-c91a3')), /not an approved request/],
    ['another database', req(ROOT.replace('(default)', 'analytics')), /not an approved request/],
    ['another project (IAM)', req(IAM.replace(P, 'registerdesk-c91a3'), { method: 'POST' }), /not an approved request/],
    // queries
    ['document get without a mask', req(`${ROOT}/documents/events/a`), /mask\.fieldPaths/],
    ['document get with another parameter', req(`${ROOT}/documents/events/a?mask.fieldPaths=uid&pageSize=5`), /mask\.fieldPaths/],
    ['runQuery with a query', req(`${ROOT}/documents:runQuery?x=1`, { method: 'POST' }), /must not carry a query/],
    // redirect / signal / token confinement
    ['redirect follow', req(ROOT, { redirect: 'follow' }), /redirects must be disabled/],
    ['redirect error', req(ROOT, { redirect: 'error' }), /redirects must be disabled/],
    ['redirect missing', req(ROOT, { redirect: undefined }), /redirects must be disabled/],
    ['no AbortSignal', req(ROOT, { hasSignal: false }), /AbortSignal/],
    ['a Google token to another host', req('https://evil.example/', { authorization: 'Bearer ya29.abc' }), /Google access token may be sent only/],
    ['a Google token (lowercase scheme) to another host', req('https://storage.example/', { authorization: 'bearer ya29.abc' }), /Google access token may be sent only/],
  ] as Array<[string, GuardedRequest, RegExp]>)('refuses %s', (_n, r, msg) => { expect(reason(r)).toMatch(msg) })

  it('an invalid profile target is refused', () => {
    for (const t of [{ projectId: 'demo-x', databaseId: '(default)' }, { projectId: 'X', databaseId: '(default)' }, { projectId: P, databaseId: '' }, { projectId: P, databaseId: 'bad db' }]) {
      expect(validateNetworkTarget(t)).not.toBeNull(); expect(evaluateProductionRequest(req(ROOT), t).ok).toBe(false)
    }
  })
})

// ═══ 2. TLS targets and public addresses ══════════════════════════════════════
describe.skipIf(!NODE_OK)('WP-3 · TLS targets and the public-address rule', () => {
  it('TLS: an approved host on 443 with servername === host only', () => {
    for (const h of PRODUCTION_NETWORK_HOSTS) expect(checkTlsTarget({ host: h, servername: h, port: 443 })).toBeNull()
    expect(checkTlsTarget({ host: 'firestore.googleapis.com', servername: 'evil.example', port: 443 })).toMatch(/server name/)
    expect(checkTlsTarget({ host: 'firestore.googleapis.com', servername: undefined, port: 443 })).toMatch(/server name/)
    expect(checkTlsTarget({ host: 'firestore.googleapis.com', servername: 'firestore.googleapis.com', port: 444 })).toMatch(/443/)
    expect(checkTlsTarget({ host: 'evil.example', servername: 'evil.example', port: 443 })).toMatch(/outside the approved/)
    expect(checkTlsTarget({ host: '142.250.0.1', servername: 'firestore.googleapis.com', port: 443 })).toMatch(/outside the approved/)
  })
  it.each([
    // IPv4 non-public
    '0.0.0.0', '0.1.2.3', '10.0.0.1', '10.255.255.255', '100.64.0.1', '100.127.255.255', '127.0.0.1', '127.255.0.9', '169.254.169.254', '172.16.0.1', '172.31.255.255',
    '192.0.0.8', '192.0.2.10', '192.88.99.1', '192.168.1.1', '198.18.0.1', '198.19.255.255', '198.51.100.7', '203.0.113.9', '224.0.0.1', '239.255.255.250', '240.0.0.1', '255.255.255.255',
    // IPv6 non-public
    '::', '::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1', '::ffff:7f00:1', '::127.0.0.1', '64:ff9b::808:808', '100::1', '2001::1', '2001:0:4136:e378::1', '2001:db8::1', '2002:c000:204::1',
    '3fff::1', 'fc00::1', 'fd12:3456::1', 'fe80::1', 'fe80::1%eth0', 'fec0::1', 'ff02::1', 'ff0e::1',
    // malformed
    'not-an-ip', '', '1.2.3', '1.2.3.4.5', '256.1.1.1', '::g', null, 42,
  ] as unknown[])('%s is NOT public', ip => { expect(isPublicAddress(ip)).toBe(false) })
  it.each(['8.8.8.8', '142.250.72.10', '100.128.0.1', '172.32.0.1', '192.169.0.1', '2607:f8b0:4005:80a::200a', '2a00:1450:4001::1', '::ffff:8.8.8.8'])('%s is public', ip => { expect(isPublicAddress(ip)).toBe(true) })
})

// ═══ 3. the connection's own DNS (fake resolver, in process) ══════════════════
describe.skipIf(!NODE_OK)('WP-3 · the guarded lookup (the resolution the connection actually uses)', () => {
  const fake = (answer: Array<{ address: string; family: number }>) => (_h: unknown, opts: any, cb: any) => process.nextTick(() => (opts?.all ? cb(null, answer) : cb(null, answer[0].address, answer[0].family)))
  const run = (lookup: ReturnType<typeof createGuardedLookup>, host: string, opts: unknown) => new Promise<{ err: unknown; address: unknown }>(res => lookup(host, opts, (err: unknown, address: unknown) => res({ err, address })))
  it('passes only public answers, in both lookup modes', async () => {
    const pub = [{ address: '142.250.72.10', family: 4 }, { address: '2607:f8b0:4005:80a::200a', family: 6 }]
    expect(await run(createGuardedLookup(fake(pub), 'firestore.googleapis.com'), 'firestore.googleapis.com', { all: true })).toEqual({ err: null, address: pub })
    expect(await run(createGuardedLookup(fake(pub), 'firestore.googleapis.com'), 'firestore.googleapis.com', { all: false })).toEqual({ err: null, address: '142.250.72.10' })
  })
  it('DNS rebinding: ANY non-public answer refuses the whole resolution (never filtered)', async () => {
    for (const bad of [[{ address: '142.250.72.10', family: 4 }, { address: '10.0.0.5', family: 4 }], [{ address: '169.254.169.254', family: 4 }], [{ address: '::1', family: 6 }],
      [{ address: '2607:f8b0::1', family: 6 }, { address: 'fe80::1', family: 6 }], [{ address: '::ffff:127.0.0.1', family: 6 }], []]) {
      const r = await run(createGuardedLookup(fake(bad as any), 'firestore.googleapis.com'), 'firestore.googleapis.com', { all: true })
      expect(r.err, JSON.stringify(bad)).toBeInstanceOf(InventoryTripwireError); expect(r.address).toBeUndefined()
    }
  })
  it('only the approved TLS host is resolved; a resolver error passes through', async () => {
    let called = 0
    const counting = (...a: any[]) => { called++; return (fake([{ address: '8.8.8.8', family: 4 }]) as any)(...a) }
    const r = await run(createGuardedLookup(counting, 'firestore.googleapis.com'), 'evil.example', { all: true })
    expect(r.err).toBeInstanceOf(InventoryTripwireError); expect(called).toBe(0)
    const failing = (_h: unknown, _o: unknown, cb: any) => process.nextTick(() => cb(Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' })))
    expect(((await run(createGuardedLookup(failing, 'oauth2.googleapis.com'), 'oauth2.googleapis.com', {})).err as any).code).toBe('ENOTFOUND')
  })
})

// ═══ 4. the Cloud Shell environment ═══════════════════════════════════════════
describe.skipIf(!NODE_OK)('WP-3 · Cloud Shell environment profile (strict allow-list; names only, never values)', () => {
  const clean = { HOME: '/home/op', USER: 'op', LOGNAME: 'op', SHELL: '/bin/bash', PATH: '/usr/bin', PWD: '/home/op', TERM: 'xterm-256color', LANG: 'en_US.UTF-8', LC_ALL: 'C.UTF-8', HOSTNAME: 'cs-1', SHLVL: '1', _: '/usr/bin/node',
    TMPDIR: '/tmp', NVM_DIR: '/home/op/.nvm', NVM_BIN: '/home/op/.nvm/v22/bin', JITI_TSCONFIG_PATHS: '/home/op/rd/tsconfig.json',
    CLOUD_SHELL: 'true', DEVSHELL_PROJECT_ID: P, GOOGLE_CLOUD_PROJECT: P, CLOUDSDK_CONFIG: '/tmp/tmp.x/configurations', DEVSHELL_GCLOUD_CONFIG: 'cloudshell-1', DEVSHELL_CLIENT_PORT: '39999',
    METADATA_SERVER_DETECTION: 'none' }
  const check = (env: Record<string, string | undefined>, platform = 'linux') => checkCloudShellEnvironment(env, { projectId: P, platform })
  it('a clean Cloud Shell environment on Linux is accepted', () => { expect(check(clean)).toEqual([]) })
  it('Windows (and any non-Linux platform) is refused', () => {
    expect(check(clean, 'win32').join()).toMatch(/Windows platform is refused/)
    expect(check(clean, 'darwin').join()).toMatch(/runs only in Cloud Shell/)
  })
  it.each([
    ['HTTPS_PROXY', 'http://proxy:3128', /proxy configuration is refused/], ['http_proxy', 'x', /proxy/], ['ALL_PROXY', 'x', /proxy/], ['NO_PROXY', '*', /proxy/], ['NODE_USE_ENV_PROXY', '1', /proxy/], ['GRPC_PROXY', 'x', /proxy/],
    ['NODE_TLS_REJECT_UNAUTHORIZED', '0', /TLS overrides/], ['NODE_EXTRA_CA_CERTS', '/tmp/evil.pem', /TLS overrides/], ['SSL_CERT_FILE', 'x', /TLS overrides/], ['SSL_CERT_DIR', 'x', /TLS overrides/], ['SSLKEYLOGFILE', '/tmp/k', /TLS overrides/],
    ['NODE_OPTIONS', '--require /tmp/x.js', /NODE_OPTIONS is refused/],
    ['GOOGLE_APPLICATION_CREDENTIALS', '/k.json', /credential/], ['CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE', '/k.json', /credential/], ['CLOUDSDK_AUTH_ACCESS_TOKEN_FILE', '/t', /access token|credential/],
    ['FIREBASE_SERVICE_ACCOUNT_KEY', 'eyJ', /credential/],
    ['GCLOUD_ACCESS_TOKEN', 'ya29.x', /access token is never read/], ['GITHUB_TOKEN', 'x', /access token/], ['INVENTORY_INTEGRITY_KEY', 'x', /keys are never read/],
    ['FIRESTORE_EMULATOR_HOST', '127.0.0.1:8080', /emulator configuration/],
    ['R2_ACCESS_KEY_ID', 'x', /storage-provider credentials/], ['AWS_SECRET_ACCESS_KEY', 'x', /storage-provider/], ['CLOUDFLARE_API_TOKEN', 'x', /access token|storage-provider/],
    ['TICKET_SECRET', 'x', /application environment/], ['NEXT_PUBLIC_APP_URL', 'x', /application environment/],
    ['SOME_UNKNOWN_VAR', 'x', /not on the Cloud Shell environment allow-list/], ['CLOUDSDK_CORE_PROJECT', P, /not on the Cloud Shell environment allow-list/],
  ] as Array<[string, string, RegExp]>)('refuses %s', (name, value, msg) => {
    const out = check({ ...clean, [name]: value }).join(' | ')
    expect(out).toMatch(msg); expect(out).toContain(name)
    if (value.length > 3) expect(out).not.toContain(value)                       // the value is never echoed
  })
  it('missing or wrong METADATA_SERVER_DETECTION, conflicting project variables, an odd CLOUD_SHELL, a bad project', () => {
    expect(check({ ...clean, METADATA_SERVER_DETECTION: undefined }).join()).toMatch(/METADATA_SERVER_DETECTION must be "none"/)
    expect(check({ ...clean, METADATA_SERVER_DETECTION: 'auto' }).join()).toMatch(/METADATA_SERVER_DETECTION/)
    expect(check({ ...clean, GOOGLE_CLOUD_PROJECT: 'registerdesk-c91a3' }).join()).toMatch(/GOOGLE_CLOUD_PROJECT names a different project/)
    expect(check({ ...clean, DEVSHELL_PROJECT_ID: '' }).join()).toMatch(/DEVSHELL_PROJECT_ID names a different project/)
    expect(check({ ...clean, CLOUD_SHELL: 'yes' }).join()).toMatch(/CLOUD_SHELL has an unexpected value/)
    expect(checkCloudShellEnvironment(clean, { projectId: 'Bad', platform: 'linux' }).join()).toMatch(/target project id is invalid/)
    expect(check({ ...clean, GOOGLE_CLOUD_PROJECT: 'registerdesk-c91a3' }).join()).not.toContain('registerdesk-c91a3')
  })
})

// ═══ 5. activation and the production entry points ════════════════════════════
describe.skipIf(!NODE_OK)('WP-3 · production stays locked (two locks); nothing selects it at run time', () => {
  it('PRODUCTION_ACTIVATION is frozen and NOT approved; assertProductionActivated refuses', () => {
    expect(PRODUCTION_ACTIVATION).toEqual({ approved: false, approvalRef: null }); expect(Object.isFrozen(PRODUCTION_ACTIVATION)).toBe(true)
    expect(() => assertProductionActivated('x')).toThrow(ProductionNotActivatedError)
    expect(() => assertProductionActivated('x')).toThrow(AdapterNotApprovedError)              // still the existing refusal class
  })
  it('every production entry point refuses — the REST and evidence targets now via lock 2 first', () => {
    const cfg = { projectId: 'registerdesk-c91a3', databaseId: '(default)', approvedPrincipal: 'rd-inventory-extractor@registerdesk-c91a3.iam.gserviceaccount.com' }
    expect(() => createProductionFirestoreSource(cfg)).toThrow(AdapterNotApprovedError)
    expect(() => createProductionFirestoreCounter(cfg)).toThrow(AdapterNotApprovedError)
    for (const d of ['metadata-worker', 'temporary-credentials'] as const) expect(() => createProductionR2Source(d)).toThrow(AdapterNotApprovedError)
    expect(() => createIdentityEvidenceClient({ target: { kind: 'production' }, timeoutMs: 1000 })).toThrow(ProductionNotActivatedError)
    expect(() => createFirestoreRestReaders({ target: { kind: 'production', projectId: cfg.projectId, databaseId: '(default)' }, identity: { kind: 'impersonated-service-account', verified: true, principal: cfg.approvedPrincipal, projectId: cfg.projectId, databaseId: '(default)' }, auth: { bearerToken: () => 'x' }, timeoutMs: 1000 })).toThrow(ProductionNotActivatedError)
  })
  it('statically: the CLI keeps the OFFLINE guard; no env/flag selects a profile or activation; the env check runs after the refusal and before fd 3', () => {
    const root = process.cwd()
    const code = fs.readFileSync(path.join(root, 'scripts/inventory-extract.ts'), 'utf8').replace(/^\s*(\/\/|\*|\/\*\*).*$/gm, '')
    expect(code.match(/installNetworkGuard\(([^)]*)\)/g)).toEqual(['installNetworkGuard(null)'])
    expect(code).not.toMatch(/kind:\s*'production'\s*,\s*projectId[^}]*\}\s*\)\s*$|installNetworkGuard\(\s*\{/m)
    expect(code).not.toMatch(/PRODUCTION_ACTIVATION|approved\s*[:=]\s*true/)
    expect(code).not.toMatch(/process\.env\.[A-Z_]*(PROFILE|PRODUCTION|ACTIVAT|NETWORK)|--production|--profile|--activate/)
    const refusal = code.indexOf('AdapterNotApprovedError) return refuse(')
    expect(refusal).toBeGreaterThan(0)
    expect(refusal).toBeLessThan(code.indexOf('checkCloudShellEnvironment('))
    expect(code.indexOf('checkCloudShellEnvironment(')).toBeLessThan(code.indexOf('readAccessTokenFromFd('))
    const act = fs.readFileSync(path.join(root, 'features/media-studio/inventory/productionActivation.ts'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
    expect(act).not.toMatch(/process\.|readFileSync|argv|['"]node:/)
    for (const f of ['productionNetworkPolicy.ts', 'cloudShellEnvironment.ts']) {
      const s = fs.readFileSync(path.join(root, 'features/media-studio/inventory', f), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
      expect(s, f).not.toMatch(/process\.env|readFileSync|fetch\(|console\./)
    }
  })
})

// ═══ 6. the real guard in a child process ═════════════════════════════════════
describe.skipIf(!NODE_OK)('WP-3 · the installed production guard (child process; recording stub + fake non-public DNS — nothing is contacted)', () => {
  type Row = { outcome: string; reason: string; attempts: number; stubbed: boolean }
  let probe: { controlAttempts: number; totalAttempts: number; stubbedCount: number; lookups: string[]; results: Record<string, Row>; fatal?: string }
  beforeAll(async () => {
    const repo = process.cwd()
    const env = {} as NodeJS.ProcessEnv                                        // NODE_ENV deliberately absent
    env.JITI_TSCONFIG_PATHS = path.join(repo, 'tsconfig.json')
    for (const k of ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'windir', 'TEMP', 'TMP', 'USERPROFILE', 'HOME']) if (process.env[k]) env[k] = process.env[k]
    const r = await runInventoryCli(path.join(repo, 'node_modules', 'jiti', 'lib', 'jiti-cli.mjs'), repo, 'features/media-studio/tests/fixtures/productionGuardProbe.ts', [], env)
    probe = JSON.parse(r.stdout.trim().split('\n').pop() || '{}')
    if (probe.fatal || !probe.results) throw new Error(`probe failed: ${probe.fatal ?? r.stderr.slice(0, 500)}`)
  }, 120_000)

  it('the TCP-attempt counter works (positive control before the guard), and NOTHING else ever opened a connection', () => {
    expect(probe.controlAttempts).toBeGreaterThanOrEqual(1)
    expect(probe.totalAttempts).toBe(0)
    for (const [name, r] of Object.entries(probe.results)) expect(r.attempts, name).toBe(0)
  })
  it('approved requests pass the guard (to the recording stub only); every other request is BLOCKED before the stub', () => {
    const approved = Object.entries(probe.results).filter(([n]) => n.startsWith('approved:'))
    expect(approved).toHaveLength(6)
    for (const [n, r] of approved) { expect(r.outcome, n).toBe('ALLOWED'); expect(r.stubbed, n).toBe(true) }
    expect(probe.stubbedCount).toBe(6)
    for (const [n, r] of Object.entries(probe.results).filter(([n]) => n.startsWith('refused:'))) { expect(r.outcome, n).toBe('BLOCKED'); expect(r.stubbed, n).toBe(false) }
    expect(probe.results['refused: dispatcher option'].reason).toMatch(/unapproved option/)
    expect(probe.results['refused: Request object'].reason).toMatch(/no Request objects/)
    expect(probe.results['refused: Google token to another host'].reason).toMatch(/Google access token may be sent only/)
  })
  it('the REAL undici fetch, captured BEFORE the guard, cannot bypass it: TLS host checks and the connection-scoped DNS refuse', () => {
    expect(probe.results['bypass: real fetch, unapproved host']).toMatchObject({ outcome: 'BLOCKED', reason: expect.stringMatching(/tls\.connect refused: TLS to a host outside/) })
    expect(probe.results['bypass: real fetch, plain http']).toMatchObject({ outcome: 'BLOCKED', reason: expect.stringMatching(/net\.connect refused/) })
    for (const n of ['bypass: real fetch, approved host → private DNS', 'bypass: real fetch, approved host → metadata DNS', 'bypass: real fetch, approved host → ULA + loopback DNS']) {
      expect(probe.results[n], n).toMatchObject({ outcome: 'BLOCKED', attempts: 0, reason: expect.stringMatching(/returned a non-public address/) })
    }
    // the connection's OWN lookup ran (via the injected resolver) — exactly once per approved-host bypass, never globally
    expect(probe.lookups).toEqual(['firestore.googleapis.com', 'oauth2.googleapis.com', 'cloudresourcemanager.googleapis.com'])
  })
  it('raw TLS, plain TCP/HTTP, raw https, http2, global DNS, UDP, child processes and workers are refused', () => {
    for (const n of ['tls: servername mismatch', 'tls: port 444', 'tls: unapproved host', 'tls: caller lookup', 'tls: caller socket', 'tls: positional form',
      'net.connect', 'net.createConnection', 'http.request', 'https.request', 'http2.connect', 'dgram.createSocket', 'child_process.spawn', 'child_process.execSync',
      'worker_threads.Worker', 'dns.lookup (global)', 'dns.promises.lookup (global)']) {
      expect(probe.results[n], n).toMatchObject({ outcome: 'BLOCKED', attempts: 0 })
    }
    expect(probe.results['tls: servername mismatch'].reason).toMatch(/server name/)
  })
  it('the guard is installed once: a different profile throws; the same profile is a no-op', () => {
    expect(probe.results['second install: a different profile']).toMatchObject({ outcome: 'BLOCKED', reason: expect.stringMatching(/installed once per process/) })
    expect(probe.results['second install: offline'].outcome).toBe('BLOCKED')
    expect(probe.results['second install: the same profile (no-op)'].outcome).toBe('ALLOWED')
  })
})
