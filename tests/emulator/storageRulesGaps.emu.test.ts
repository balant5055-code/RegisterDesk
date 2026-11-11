// RBC release prep (2026-11-10) — storage.rules coverage the RD-SEC-01 suite (storageRules.emu.test.ts) leaves open:
//   • the platform File Uploads switch (platformSettings/uploads): missing / enabled / disabled / malformed — on WRITES
//     only; reads and deletes of existing files are never affected;
//   • the size limits: 10 MB for images (event + organizer assets, certificate images), 25 MB for certificate PDFs;
//   • nested certificate-builder assets (certificates/templates/{uid}/{eventId}/assets/...);
//   • PDF accepted only on the certificate-template path;
//   • deletion by ANOTHER organizer refused on every owner-scoped path.
// Same surface as RD-SEC-01: the Storage emulator's REST API with real Auth-emulator ID tokens. The switch document is
// written in the emulator's Firestore and ALWAYS restored to its prior state (the rule reads it cross-service).

import { describe, it, expect, beforeAll, afterAll } from 'vitest'

const HOST = process.env.FIREBASE_STORAGE_EMULATOR_HOST
const AUTH = process.env.FIREBASE_AUTH_EMULATOR_HOST
const FS_HOST = process.env.FIRESTORE_EMULATOR_HOST
const PROJECT = process.env.GCLOUD_PROJECT ?? 'demo-registerdesk'
const BUCKET = process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET ?? 'demo-registerdesk.appspot.com'
const describeEmu = HOST && AUTH && FS_HOST ? describe : describe.skip
const T = 120_000
const P = `stgaps-${process.pid}`
const PASSWORD = 'StGapsPassw0rd!'
const MB = 1024 * 1024

async function signUp(email: string): Promise<{ uid: string; token: string }> {
  const r = await fetch(`http://${AUTH}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=fake`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: PASSWORD, returnSecureToken: true }),
  })
  const j = await r.json() as { localId: string; idToken: string }
  return { uid: j.localId, token: j.idToken }
}
const bytes = (n: number) => new Uint8Array(n)                    // content is irrelevant to the rules
const objUrl = (path: string) => `http://${HOST}/v0/b/${BUCKET}/o/${encodeURIComponent(path)}`
async function upload(path: string, token: string | null, body: Uint8Array = bytes(16), type = 'image/png'): Promise<number> {
  const r = await fetch(`http://${HOST}/v0/b/${BUCKET}/o?name=${encodeURIComponent(path)}`, {
    method: 'POST', headers: { 'content-type': type, ...(token ? { authorization: `Firebase ${token}` } : {}) }, body,
  })
  return r.status
}
const read = async (path: string, token: string | null) =>
  (await fetch(objUrl(path), { headers: token ? { authorization: `Firebase ${token}` } : {} })).status
const del = async (path: string, token: string | null) =>
  (await fetch(objUrl(path), { method: 'DELETE', headers: token ? { authorization: `Firebase ${token}` } : {} })).status
const ok = (s: number) => s >= 200 && s < 300
const denied = (s: number) => s === 401 || s === 403

// ── the switch document, through the Firestore emulator REST API (admin bypass: `Bearer owner`) ─────────────────
const SWITCH = `http://${FS_HOST}/v1/projects/${PROJECT}/databases/(default)/documents/platformSettings/uploads`
const ADMIN = { authorization: 'Bearer owner', 'content-type': 'application/json' }
type FsDoc = { fields?: Record<string, unknown> } | null
async function getSwitch(): Promise<FsDoc> {
  const r = await fetch(SWITCH, { headers: ADMIN })
  return r.status === 404 ? null : await r.json() as FsDoc
}
async function setSwitch(fields: Record<string, unknown> | null): Promise<void> {
  const r = fields === null
    ? await fetch(SWITCH, { method: 'DELETE', headers: ADMIN })
    : await fetch(SWITCH, { method: 'PATCH', headers: ADMIN, body: JSON.stringify({ fields }) })
  if (!r.ok) throw new Error(`switch write failed: ${r.status}`)
}

describeEmu('storage.rules · coverage gaps (upload switch, sizes, nested builder assets, PDF, foreign deletes)', () => {
  let a: { uid: string; token: string }
  let b: { uid: string; token: string }
  let original: FsDoc = null
  beforeAll(async () => {
    a = await signUp(`${P}-a@registerdesk.test`)
    b = await signUp(`${P}-b@registerdesk.test`)
    original = await getSwitch()
  }, T)
  afterAll(async () => {
    // Restore exactly what was there (another suite or session may rely on it).
    await setSwitch(original ? (original.fields ?? {}) : null)
  }, T)

  it('upload switch: missing → allowed; enabled → allowed; disabled or malformed → refused; reads/deletes unaffected', async () => {
    const path = (n: string) => `organizer-assets/${a.uid}/sw-${n}.png`
    try {
      await setSwitch(null)
      expect(ok(await upload(path('missing'), a.token)), 'no switch document').toBe(true)
      await setSwitch({ enabled: { booleanValue: true } })
      expect(ok(await upload(path('on'), a.token)), 'enabled == true').toBe(true)
      await setSwitch({ enabled: { booleanValue: false } })
      expect(denied(await upload(path('off'), a.token)), 'enabled == false').toBe(true)
      expect(denied(await upload(`event-assets/${a.uid}/e1/banner/off.png`, a.token)), 'event-assets too').toBe(true)
      expect(denied(await upload(`certificates/templates/${a.uid}/e1/off.pdf`, a.token, bytes(16), 'application/pdf')), 'certificates too').toBe(true)
      // switched OFF: existing files can still be read and deleted by their owner
      expect(ok(await read(path('on'), null))).toBe(true)
      expect(ok(await del(path('on'), a.token))).toBe(true)
      await setSwitch({ enabled: { stringValue: 'true' } })
      expect(denied(await upload(path('malformed'), a.token)), 'a non-boolean value fails closed').toBe(true)
      await setSwitch({})
      expect(denied(await upload(path('nofield'), a.token)), 'a document without `enabled` fails closed').toBe(true)
    } finally {
      await setSwitch(original ? (original.fields ?? {}) : null)
    }
  }, T)

  it('size limits: images ≤ 10 MB (event, organizer, certificate image); certificate PDF ≤ 25 MB', async () => {
    await setSwitch(null)
    expect(ok(await upload(`organizer-assets/${a.uid}/big-ok.png`, a.token, bytes(10 * MB)))).toBe(true)
    expect(denied(await upload(`organizer-assets/${a.uid}/big-no.png`, a.token, bytes(10 * MB + 1)))).toBe(true)
    expect(ok(await upload(`event-assets/${a.uid}/e1/banner/big-ok.jpg`, a.token, bytes(10 * MB), 'image/jpeg'))).toBe(true)
    expect(denied(await upload(`event-assets/${a.uid}/e1/banner/big-no.jpg`, a.token, bytes(10 * MB + 1), 'image/jpeg'))).toBe(true)
    expect(ok(await upload(`certificates/templates/${a.uid}/e1/t-ok.pdf`, a.token, bytes(25 * MB), 'application/pdf'))).toBe(true)
    expect(denied(await upload(`certificates/templates/${a.uid}/e1/t-no.pdf`, a.token, bytes(25 * MB + 1), 'application/pdf'))).toBe(true)
    expect(denied(await upload(`certificates/templates/${a.uid}/e1/img-no.png`, a.token, bytes(10 * MB + 1))), 'a certificate IMAGE keeps the 10 MB limit').toBe(true)
  }, T)

  it('nested certificate-builder assets: owner writes/reads/deletes; another organizer and anonymous cannot', async () => {
    await setSwitch(null)
    const path = `certificates/templates/${a.uid}/e1/assets/signature/sig.png`
    expect(ok(await upload(path, a.token))).toBe(true)
    expect(ok(await upload(`certificates/templates/${a.uid}/e1/assets/seal/deep/nested/seal.jpg`, a.token, bytes(16), 'image/jpeg'))).toBe(true)
    expect(denied(await upload(`certificates/templates/${a.uid}/e1/assets/logo/x.png`, b.token))).toBe(true)
    expect(ok(await read(path, a.token))).toBe(true)
    expect(denied(await read(path, b.token))).toBe(true)
    expect(denied(await read(path, null))).toBe(true)
    expect(denied(await del(path, b.token))).toBe(true)
    expect(ok(await del(path, a.token))).toBe(true)
  }, T)

  it('PDF is accepted only on the certificate-template path', async () => {
    await setSwitch(null)
    expect(ok(await upload(`certificates/templates/${a.uid}/e1/template.pdf`, a.token, bytes(64), 'application/pdf'))).toBe(true)
    expect(denied(await upload(`organizer-assets/${a.uid}/doc.pdf`, a.token, bytes(64), 'application/pdf'))).toBe(true)
    expect(denied(await upload(`event-assets/${a.uid}/e1/banner/doc.pdf`, a.token, bytes(64), 'application/pdf'))).toBe(true)
    // certificate images are JPEG / PNG only
    expect(denied(await upload(`certificates/templates/${a.uid}/e1/x.webp`, a.token, bytes(16), 'image/webp'))).toBe(true)
  }, T)

  it('another organizer can never delete an owner\'s file, on any owner-scoped path', async () => {
    await setSwitch(null)
    const paths: Array<[string, string]> = [
      [`event-assets/${a.uid}/e1/logo/l.png`, 'image/png'],
      [`organizer-assets/${a.uid}/favicon.png`, 'image/png'],
      [`certificates/templates/${a.uid}/e1/keep.pdf`, 'application/pdf'],
    ]
    for (const [p, type] of paths) {
      expect(ok(await upload(p, a.token, bytes(16), type)), p).toBe(true)
      expect(denied(await del(p, b.token)), `${p} · other organizer`).toBe(true)
      expect(denied(await del(p, null)), `${p} · anonymous`).toBe(true)
      expect(ok(await del(p, a.token)), `${p} · owner`).toBe(true)
    }
  }, T)
})
