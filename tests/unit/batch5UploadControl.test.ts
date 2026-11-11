// RD-B5 · Task 7 — the platform File Uploads switch, image content checks, and where they are
// enforced. Real routes against the emulator are in tests/emulator/uploadControl.emu.test.ts; the
// storage.rules behaviour is validated against a throwaway Storage + Firestore emulator.

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'

const h = vi.hoisted(() => ({ get: (async () => ({ exists: false, data: () => undefined })) as () => Promise<unknown>, signed: '' as string, fetchImpl: null as null | ((u: string, i?: RequestInit) => Promise<Response>) }))
vi.mock('@/lib/firebase/admin', () => ({ adminDb: { doc: () => ({ get: () => h.get() }) } }))
vi.mock('@/features/platform-storage', () => ({ storage: { generateSignedUrl: async () => { if (!h.signed) throw new Error('not configured'); return h.signed } } }))

import { resolveUploadControl, uploadsRefusalMessage, UPLOADS_DISABLED_MESSAGE, UPLOAD_SETTINGS_DOC } from '@/lib/uploads/uploadControl'
import { readUploadControl, uploadsRefusal } from '@/lib/uploads/uploadControlServer'
import { sniffUploadedImage, contentMatchesDeclared } from '@/lib/uploads/contentCheck'
import { readObjectHead } from '@/lib/uploads/readObjectHead'

const ROOT = path.resolve(__dirname, '../..')
const code = (rel: string) => readFileSync(path.resolve(ROOT, rel), 'utf8').replace(/\r\n/g, '\n')
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10])
const PNG  = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d])
const WEBP = new Uint8Array([0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4, 0x57, 0x45, 0x42, 0x50])
const AVIF = new Uint8Array([0, 0, 0, 0x1c, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66])
const text = (s: string) => new TextEncoder().encode(s)

// ═══ The switch ══════════════════════════════════════════════════════════════════

describe('the switch: default ON, explicit OFF, anything unreadable is OFF', () => {
  it('no document ⇒ on (installations before the switch keep working)', () => {
    expect(resolveUploadControl({ ok: true, exists: false })).toEqual({ enabled: true, status: 'enabled' })
  })
  it('enabled true / false', () => {
    expect(resolveUploadControl({ ok: true, exists: true, data: { enabled: true } })).toEqual({ enabled: true, status: 'enabled' })
    expect(resolveUploadControl({ ok: true, exists: true, data: { enabled: false } })).toEqual({ enabled: false, status: 'disabled' })
  })
  it('a malformed document or a failed read fails CLOSED', () => {
    for (const data of [{}, { enabled: 'yes' }, { enabled: 1 }, { enabled: null }, null]) {
      expect(resolveUploadControl({ ok: true, exists: true, data }), JSON.stringify(data)).toEqual({ enabled: false, status: 'unreadable' })
    }
    expect(resolveUploadControl({ ok: false })).toEqual({ enabled: false, status: 'unreadable' })
  })
  it('messages say what happened', () => {
    expect(uploadsRefusalMessage('disabled')).toBe(UPLOADS_DISABLED_MESSAGE)
    expect(uploadsRefusalMessage('unreadable')).toMatch(/couldn’t confirm/)
    expect(UPLOAD_SETTINGS_DOC).toBe('platformSettings/uploads')
  })
})

describe('server read is fresh and fails closed', () => {
  beforeEach(() => { h.get = async () => ({ exists: false, data: () => undefined }) })
  it('an unreadable Firestore refuses uploads with 503', async () => {
    h.get = async () => { throw new Error('UNAVAILABLE') }
    expect(await readUploadControl()).toEqual({ enabled: false, status: 'unreadable' })
    const r = await uploadsRefusal()
    expect(r?.status).toBe(503)
    expect(await r?.json()).toMatchObject({ success: false, code: 'UPLOADS_DISABLED' })
  })
  it('OFF ⇒ 423 with the message; ON ⇒ null (the route continues)', async () => {
    h.get = async () => ({ exists: true, data: () => ({ enabled: false }) })
    const off = await uploadsRefusal()
    expect(off?.status).toBe(423)
    expect((await off?.json()).error).toBe(UPLOADS_DISABLED_MESSAGE)
    h.get = async () => ({ exists: true, data: () => ({ enabled: true }) })
    expect(await uploadsRefusal()).toBeNull()
  })
  it('every call reads Firestore (no cache)', async () => {
    let n = 0
    h.get = async () => { n++; return { exists: false, data: () => undefined } }
    await readUploadControl(); await readUploadControl(); await uploadsRefusal()
    expect(n).toBe(3)
  })
})

// ═══ Content checks ══════════════════════════════════════════════════════════════

describe('what an uploaded image actually is', () => {
  it('recognises JPEG, PNG, WebP and AVIF by their bytes', () => {
    expect(sniffUploadedImage(JPEG)).toBe('image/jpeg')
    expect(sniffUploadedImage(PNG)).toBe('image/png')
    expect(sniffUploadedImage(WEBP)).toBe('image/webp')
    expect(sniffUploadedImage(AVIF)).toBe('image/avif')
  })
  it('rejects HTML, SVG, scripts, PDFs, executables and empty files', () => {
    for (const bad of [text('<html><script>alert(1)</script>'), text('<svg xmlns="http://www.w3.org/2000/svg">'), text('#!/bin/sh\nrm -rf'),
      text('%PDF-1.7'), new Uint8Array([0x4d, 0x5a, 0x90, 0]), new Uint8Array([]), text('GIF89a')]) {
      expect(sniffUploadedImage(bad)).toBeNull()
    }
  })
  it('the bytes must match the DECLARED type (a PNG declared as JPEG is refused)', () => {
    expect(contentMatchesDeclared(JPEG, 'image/jpeg')).toBe(true)
    expect(contentMatchesDeclared(JPEG, 'image/jpg')).toBe(true)
    expect(contentMatchesDeclared(PNG, 'image/png; charset=binary')).toBe(true)
    expect(contentMatchesDeclared(PNG, 'image/jpeg')).toBe(false)
    expect(contentMatchesDeclared(text('<html>'), 'image/jpeg')).toBe(false)
    expect(contentMatchesDeclared(null, 'image/jpeg')).toBe(false)
  })
})

describe('reading only the first bytes of a stored object', () => {
  beforeEach(() => { h.signed = 'https://r2.invalid/obj?sig=1' })
  it('asks for a byte range through a signed read URL and stops after the bytes it needs', async () => {
    let seen: RequestInit | undefined
    const big = new Uint8Array(1_000_000); big.set(JPEG)
    vi.stubGlobal('fetch', async (_u: string, init?: RequestInit) => { seen = init; return new Response(big, { status: 200 }) })
    const head = await readObjectHead('events/x/photos/original/o1', 32)
    expect((seen?.headers as Record<string, string>).Range).toBe('bytes=0-31')
    expect(head?.length).toBe(32)
    expect(sniffUploadedImage(head!)).toBe('image/jpeg')
    vi.unstubAllGlobals()
  })
  it('returns the bytes even when cancelling the stream never settles (Next.js server fetch)', async () => {
    // RD-REG-DOCS-01 browser QA: in the Next.js runtime `reader.cancel()` on the fetched body did not
    // resolve, so awaiting it hung every upload completion. The read must not wait for the cancel.
    let cancelled = false
    const body = new ReadableStream<Uint8Array>({
      start(c) { c.enqueue(JPEG) },                          // the bytes arrive; the stream never closes
      cancel() { cancelled = true; return new Promise<void>(() => {}) },   // …and cancel never settles
    })
    vi.stubGlobal('fetch', async () => new Response(body, { status: 206 }))
    const head = await Promise.race([
      readObjectHead('events/x/registration-documents/o1.jpg', JPEG.length),
      new Promise<'hung'>(r => setTimeout(() => r('hung'), 1000)),
    ])
    expect(head).not.toBe('hung')
    expect(sniffUploadedImage(head as Uint8Array)).toBe('image/jpeg')
    expect(cancelled).toBe(true)                              // the stream was still asked to stop
    vi.unstubAllGlobals()
  })
  it('a failed read is null ("not verified"), never an image', async () => {
    vi.stubGlobal('fetch', async () => new Response('nope', { status: 403 }))
    expect(await readObjectHead('k', 32)).toBeNull()
    vi.stubGlobal('fetch', async () => { throw new Error('network') })
    expect(await readObjectHead('k', 32)).toBeNull()
    h.signed = ''
    expect(await readObjectHead('k', 32)).toBeNull()
    vi.unstubAllGlobals()
  })
})

// ═══ Where it is enforced ════════════════════════════════════════════════════════

const GATE = 'const uploadsOff = await uploadsRefusal()\n'
const gatedAfter = (rel: string, authLine: string) => {
  const src = code(rel)
  const g = src.indexOf(GATE)
  expect(g, rel).toBeGreaterThan(-1)
  expect(src.indexOf(authLine), rel).toBeLessThan(g)   // authentication still answers first
  return { src, g }
}

describe('every organizer / attendee upload step consults the switch, after authentication', () => {
  it('Media Studio: prepare (no URL issued) and complete (earlier URLs never registered)', () => {
    gatedAfter('app/api/organizer/media-studio/uploads/prepare/route.ts', 'const authz = await authorizeMedia(req)')
    const { src, g } = gatedAfter('app/api/organizer/media-studio/uploads/complete/route.ts', 'const authz = await authorizeMedia(req)')
    expect(g).toBeLessThan(src.indexOf('const runRegister = () => registerAsset({'))
  })
  it('photo branding: prepare and complete only (decide / enable / remove are not uploads)', () => {
    const src = code('app/api/organizer/media-studio/branding/route.ts')
    expect(src.split(GATE).length - 1).toBe(2)
    expect(src.indexOf("if (raw.action === 'prepare') {")).toBeLessThan(src.indexOf(GATE))
    expect(src.indexOf("if (raw.action === 'decide') {")).toBeLessThan(src.indexOf("if (raw.action === 'prepare') {"))
  })
  it('certificate templates: prepare and register', () => {
    gatedAfter('app/api/organizer/events/[eventId]/certificates/templates/prepare/route.ts', "const authz = await authorizeWorkspace(req, 'certificates')")
    const { src, g } = gatedAfter('app/api/organizer/events/[eventId]/certificates/templates/route.ts', 'const auth = await resolveOwner(req, eventId)')
    expect(g).toBeLessThan(src.indexOf('await createTemplate('))
  })
  it('attendee photos: POST only — viewing (GET) and removing (DELETE) are never blocked', () => {
    const src = code('app/api/attendee/photo/route.ts')
    expect(src.split(GATE).length - 1).toBe(1)
    const post = src.indexOf('export async function POST')
    expect(src.indexOf(GATE)).toBeGreaterThan(post)
    expect(src.indexOf(GATE)).toBeLessThan(src.indexOf('export async function DELETE'))
    const pub = code('app/api/events/[slug]/certificates/photo/route.ts')
    expect(pub.split(GATE).length - 1).toBe(1)
    expect(pub.indexOf(GATE)).toBeGreaterThan(pub.indexOf('export async function POST'))
  })
  it('platform-GENERATED files never consult it (certificates, badges, ZIPs, exports, print)', () => {
    for (const rel of ['lib/certificates/artifact.ts', 'lib/certificates/zipJobs.ts', 'features/finisher-badges/services/badgeService.ts',
      'app/api/certificates/[certificateId]/file/personalized/route.ts', 'lib/firebase/storage/admin.ts']) {
      expect(code(rel), rel).not.toMatch(/uploadsRefusal|uploadControl/)
    }
  })
  it('the switch is consulted ONLY in upload paths (an inventory, so a new caller is noticed)', () => {
    const hits: string[] = []
    const walk = (dir: string) => { for (const n of readdirSync(dir)) {
      const p = path.join(dir, n)
      if (statSync(p).isDirectory()) { if (!['node_modules', '.next'].includes(n) && !n.startsWith('.next')) walk(p) }
      else if (/\.(ts|tsx)$/.test(n) && readFileSync(p, 'utf8').includes('uploadsRefusal()')) hits.push(path.relative(ROOT, p).replace(/\\/g, '/'))
    } }
    for (const d of ['app', 'features', 'lib']) walk(path.join(ROOT, d))
    expect(hits.sort()).toEqual([
      'app/api/attendee/photo/route.ts',
      'app/api/events/[slug]/certificates/photo/route.ts',
      'app/api/organizer/events/[eventId]/certificates/templates/prepare/route.ts',
      'app/api/organizer/events/[eventId]/certificates/templates/route.ts',
      'app/api/organizer/media-studio/branding/route.ts',
      'app/api/organizer/media-studio/uploads/complete/route.ts',
      'app/api/organizer/media-studio/uploads/prepare/route.ts',
      // RD-B11 D9 — support-ticket screenshots (only when files are attached).
      'app/api/organizer/support/tickets/[id]/replies/route.ts',
      'app/api/organizer/support/tickets/route.ts',
      'lib/uploads/uploadControlServer.ts',
    ])
  })
  it('content is verified before anything is recorded (Media Studio + branding)', () => {
    const complete = code('app/api/organizer/media-studio/uploads/complete/route.ts')
    expect(complete.indexOf("code: 'UPLOAD_CONTENT_REJECTED'")).toBeLessThan(complete.indexOf('const runRegister = () => registerAsset({'))
    const branding = code('features/photo-branding/services/brandingService.ts')
    const fn = branding.slice(branding.indexOf('export async function saveOverlay('))
    expect(fn.indexOf("contentMatchesDeclared(head, 'image/png')")).toBeLessThan(fn.indexOf('await writeBranding('))
  })
})

describe('Super Admin control', () => {
  it('only a Super Admin can read or change it; a reason is required; the audit row is in the same transaction', () => {
    const route = code('app/api/admin/settings/uploads/route.ts')
    expect(route.match(/const gate = await requireSuperAdmin\(req\)/g)).toHaveLength(2)
    expect(route).toContain("if (reason.length < 5 || reason.length > 500)")
    expect(route).toContain("if (typeof body.enabled !== 'boolean')")
    const server = code('lib/uploads/uploadControlServer.ts')
    expect(server).toMatch(/runTransaction\(async txn => \{[\s\S]*txn\.set\(ref[\s\S]*stageAdminAudit\(txn,/)
    expect(code('lib/admin/auditConstants.ts')).toContain("'platform.uploads_switch_changed'")
  })
  it('the public status endpoint reveals only the one boolean and a message', () => {
    const status = code('app/api/uploads/status/route.ts')
    expect(status).toContain('{ enabled: state.enabled, message: state.enabled ? null : uploadsRefusalMessage(state.status) }')
    expect(status).not.toMatch(/updatedBy|reason:/)
  })
})

describe('storage.rules (browser uploads into Firebase Storage)', () => {
  const rules = code('storage.rules')
  it('the same rule: no doc ⇒ allowed; enabled == true ⇒ allowed; else (and a failed read) denied', () => {
    expect(rules).toContain('return !firestore.exists(/databases/(default)/documents/platformSettings/uploads)')
    expect(rules).toContain('|| firestore.get(/databases/(default)/documents/platformSettings/uploads).data.enabled == true;')
  })
  it('gates every WRITE rule, and no read or delete rule', () => {
    expect(rules.match(/allow write:\s+if uploadsAllowed\(\)/g)).toHaveLength(3)
    expect(rules).not.toMatch(/allow (read|delete):[^\n]*uploadsAllowed/)
    expect(rules).toContain('allow read, write: if false;')   // the deny-all is unchanged
  })
  it('the browser helpers explain a refusal in words', () => {
    const client = code('lib/firebase/storage/index.ts')
    expect(client).toContain("if ((err as { code?: unknown } | null)?.code === 'storage/unauthorized') {")
    expect(client.match(/err => \{ void explainUploadRefusal\(err\)\.catch\(reject\) \}/g)).toHaveLength(3)
  })
})
