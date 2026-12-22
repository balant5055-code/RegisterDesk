// Certificate Center: an attendee finds and downloads their certificate with their REGISTRATION ID alone — the value the
// WhatsApp certificate message gives them — and a ticket code is asked for only by the optional photo feature.
//
// Real routes against the Firestore emulator: lookup, download (/file), photo session and the photo read. Storage is
// in-memory. Nothing is sent anywhere.

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { PNG, layoutOf, textEl, imageEl } from '@/tests/helpers/certificateDesign'

const T = 60_000
const P = `ccreg${process.pid}`
const UID = `${P}-org`

const h = vi.hoisted(() => ({ objects: new Map<string, Uint8Array>() }))
vi.mock('@/features/platform-storage', async orig => {
  const actual = await orig<typeof import('@/features/platform-storage')>()
  return { ...actual, storage: {
    upload: async (i: { type: never; eventSlug: string; id: string; body: Uint8Array }) => {
      const path = actual.buildObjectKey({ type: i.type, eventSlug: i.eventSlug, objectId: i.id } as never)
      h.objects.set(path, i.body); return { metadata: { path, size: i.body.byteLength } }
    },
    download: async (k: string) => { const b = h.objects.get(k); if (!b) throw new Error('missing object'); return { body: b, mimeType: 'application/pdf', size: b.byteLength } },
    exists: async (k: string) => h.objects.has(k),
    delete: async (k: string) => { h.objects.delete(k) },
    generateSignedUrl: async (i: { path: string }) => `https://signed.test/${i.path}`,
  } }
})

type Json = Record<string, unknown>
type Result = { participantName: string; certificateId: string; downloadCapability: string }

describe('Certificate Center · registration ID lookup, ticket code only for the photo', () => {
  let db: import('firebase-admin/firestore').Firestore
  let lookupPOST: (r: NextRequest, c: { params: Promise<{ slug: string }> }) => Promise<Response>
  let sessionPOST: typeof lookupPOST
  let photoGET: typeof lookupPOST
  let fileGET: (r: NextRequest, c: { params: Promise<{ certificateId: string }> }) => Promise<Response>
  let newId: () => string
  const docs: string[] = []
  const ev = { a: `${P}-a`, b: `${P}-b` }
  const people = {
    asha:  { reg: `${P}-reg-asha`,  code: 'RD-ASHA0001', name: 'Asha Raman',  slug: ev.a, cert: '' },
    ravi:  { reg: `${P}-reg-ravi`,  code: 'RD-RAVI0002', name: 'Ravi Kumar',  slug: ev.a, cert: '' },
    other: { reg: `${P}-reg-other`, code: 'RD-OTHR0003', name: 'Other Event', slug: ev.b, cert: '' },
  }

  const post = async (handler: typeof lookupPOST, slug: string, body: unknown, url = 'http://localhost/x') => {
    const res = await handler(new NextRequest(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }), { params: Promise.resolve({ slug }) })
    return { status: res.status, body: await res.json() as Json }
  }
  const lookup = (slug: string, body: unknown) => post(lookupPOST, slug, body)
  const results = (r: { body: Json }) => (r.body.results ?? []) as Result[]
  const session = (slug: string, r: Result, ticketCode?: string) =>
    post(sessionPOST, slug, { certificateId: r.certificateId, capability: r.downloadCapability, ...(ticketCode ? { ticketCode } : {}) })
  const download = (certificateId: string, token: string) =>
    fileGET(new NextRequest(`http://localhost/api/certificates/${certificateId}/file?token=${encodeURIComponent(token)}`), { params: Promise.resolve({ certificateId }) })

  beforeAll(async () => {
    if (!/^demo-/.test(process.env.GCLOUD_PROJECT ?? '') || !process.env.FIRESTORE_EMULATOR_HOST) throw new Error('emulator only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin') as never)
    newId = (await import('@/lib/certificates/id')).generateCertificateId
    lookupPOST  = (await import('@/app/api/events/[slug]/certificates/lookup/route')).POST as never
    sessionPOST = (await import('@/app/api/events/[slug]/certificates/photo/session/route')).POST as never
    photoGET    = (await import('@/app/api/events/[slug]/certificates/photo/route')).GET as never
    fileGET     = (await import('@/app/api/certificates/[certificateId]/file/route')).GET as never

    // One design WITH a photo area per event — the case where the photo section, and its ticket code, appears.
    for (const slug of [ev.a, ev.b]) {
      const tpl = `${slug}-tpl`, key = `events/${slug}/certificates/templates/${tpl}.png`
      h.objects.set(key, PNG)
      docs.push(`certificateTemplates/${tpl}`)
      await db.doc(`certificateTemplates/${tpl}`).set({
        templateId: tpl, eventId: `${slug}-d`, organizerUid: UID, createdBy: UID, isActive: true, name: 'Main', templateType: 'png',
        fileKey: key, fileName: 'a.png', fileSize: 10, dimensions: { width: 800, height: 600, unit: 'px' }, schemaVersion: 1,
        layout: layoutOf(textEl('name', '{{participantName}}'), { ...imageEl('photo', ''), source: 'attendeePhoto' }),
      })
    }
    for (const p of Object.values(people)) {
      p.cert = newId()
      const fileKey = `events/${p.slug}/certificates/${p.cert}.pdf`
      h.objects.set(fileKey, new Uint8Array(Buffer.from('%PDF-1.4 test')))
      docs.push(`registrations/${p.reg}`, `certificates/${p.cert}`)
      await db.doc(`registrations/${p.reg}`).set({
        id: p.reg, organizerUid: UID, eventSlug: p.slug, status: 'confirmed', ticketCode: p.code, attendee: { name: p.name, email: `${p.reg}@rd.test` },
      })
      await db.doc(`certificates/${p.cert}`).set({
        certificateId: p.cert, eventId: `${p.slug}-d`, eventSlug: p.slug, eventName: 'Bay Marathon', organizerUid: UID, registrationId: p.reg,
        memberId: null, attendeeName: p.name, attendeeEmail: `${p.reg}@rd.test`, certificateType: 'participation', status: 'generated',
        templateId: `${p.slug}-tpl`, verificationToken: 'f'.repeat(64), fileKey, downloadCount: 0, schemaVersion: 1,
      })
    }
  }, T)

  afterAll(async () => {
    if (!db) return
    await Promise.all(docs.map(d => db.recursiveDelete(db.doc(d))))
    // What the photo session wrote: grants, and the per-certificate ticket-code attempt counters.
    const { SHARED_RATE_LIMIT_COLLECTION, sharedLimitDocId } = await import('@/lib/rateLimit/shared')
    for (const p of Object.values(people)) {
      for (const x of (await db.collection('certificatePhotoGrants').where('certificateId', '==', p.cert).get()).docs) await x.ref.delete()
      await db.collection(SHARED_RATE_LIMIT_COLLECTION).doc(sharedLimitDocId('cert-photo-ticket-code-hour', `${p.slug}|${p.cert}`)).delete()
    }
  }, T)

  it('finds the certificate with the registration ID ALONE, and downloads it without any ticket code', async () => {
    const r = await lookup(ev.a, { registrationId: people.asha.reg })
    expect(r.status).toBe(200)
    expect(results(r).map(x => [x.participantName, x.certificateId])).toEqual([[people.asha.name, people.asha.cert]])
    // The download needs only what the lookup returned — even though this design has a photo area.
    const file = await download(people.asha.cert, results(r)[0].downloadCapability)
    expect(file.status).toBe(302)
    expect(file.headers.get('location')).toContain(people.asha.cert)
    // The response never carries the registration ID or the permanent token back.
    expect(JSON.stringify(r.body)).not.toContain(people.asha.reg)
    expect(JSON.stringify(r.body)).not.toContain('f'.repeat(64))
  }, T)

  it('finds the certificate with the ticket code alone (any letter case)', async () => {
    for (const code of [people.ravi.code, people.ravi.code.toLowerCase()]) {
      const r = await lookup(ev.a, { ticketCode: code })
      expect(results(r).map(x => x.certificateId)).toEqual([people.ravi.cert])
    }
  }, T)

  // RD-CERT-WA-V4 — the certificate WhatsApp shows the attendee's TICKET ID under the label "Registration ID", so the
  // attendee may paste it into the Registration ID box: it must find their certificate (and only within this event).
  it('the RD ticket ID typed in the REGISTRATION ID box finds that certificate (any case) — only within its own event', async () => {
    for (const registrationId of [people.asha.code, people.asha.code.toLowerCase(), `  ${people.asha.code} `]) {
      const r = await lookup(ev.a, { registrationId })
      expect(results(r).map(x => x.certificateId), registrationId).toEqual([people.asha.cert])
      expect(JSON.stringify(r.body)).not.toContain(people.asha.reg)               // the document id is never handed back
    }
    expect(await lookup(ev.b, { registrationId: people.asha.code })).toMatchObject({ status: 200, body: { results: [] } })
    expect(results(await lookup(ev.b, { registrationId: people.other.code })).map(x => x.certificateId)).toEqual([people.other.cert])
  }, T)

  it('both fields empty is refused, and so is sending both', async () => {
    for (const body of [{}, { registrationId: '', ticketCode: '' }, { registrationId: '   ', ticketCode: '  ' }]) {
      const r = await lookup(ev.a, body)
      expect(r.status).toBe(400)
      expect(r.body.results).toBeUndefined()
    }
    expect((await lookup(ev.a, { registrationId: people.asha.reg, ticketCode: people.asha.code })).status).toBe(400)
  }, T)

  it('an invalid registration ID finds nothing, with the same empty answer as any miss', async () => {
    for (const registrationId of ['does-not-exist', people.asha.reg.toUpperCase(), 'RD-NOSUCH99', 'x'.repeat(200)]) {
      const r = await lookup(ev.a, { registrationId })
      expect([r.status, r.body]).toEqual([200, { results: [] }])
    }
  }, T)

  it('a registration ID from ANOTHER event finds nothing here, and is found only on its own event', async () => {
    const here = await lookup(ev.a, { registrationId: people.other.reg })
    expect([here.status, here.body]).toEqual([200, { results: [] }])
    const own = await lookup(ev.b, { registrationId: people.other.reg })
    expect(results(own).map(x => x.certificateId)).toEqual([people.other.cert])
    // Nor can event A's lookup credential open event B's certificate.
    const a = results(await lookup(ev.a, { registrationId: people.asha.reg }))[0]
    expect((await post(sessionPOST, ev.b, { certificateId: people.other.cert, capability: a.downloadCapability })).status).toBe(400)
  }, T)

  it('the optional photo feature still requires the ticket code', async () => {
    const r = results(await lookup(ev.a, { registrationId: people.asha.reg }))[0]

    // Registration ID lookup alone: told a photo area exists, but nothing is opened.
    const none = await session(ev.a, r)
    expect(none.status).toBe(200)
    expect(none.body).toMatchObject({ verified: false, photoSupported: true, ticketCodeAllowed: true })
    expect(none.body.grant).toBeUndefined()
    expect(none.body.photoCapability).toBeUndefined()

    // A wrong code, and ANOTHER attendee's real code, are both refused the same way.
    for (const code of ['RD-WRONG999', people.ravi.code]) {
      const bad = await session(ev.a, r, code)
      expect(bad.status).toBe(403)
      expect(bad.body.grant).toBeUndefined()
    }

    // Without a grant the photo itself cannot be read.
    const noGrant = await photoGET(new NextRequest(`http://localhost/x?certificateId=${r.certificateId}`), { params: Promise.resolve({ slug: ev.a }) })
    expect(noGrant.status).not.toBe(200)

    // The attendee's own ticket code opens it.
    const ok = await session(ev.a, r, people.asha.code)
    expect(ok.status).toBe(200)
    expect(ok.body).toMatchObject({ verified: true, photoSupported: true })
    expect(typeof ok.body.grant).toBe('string')
    const withGrant = await photoGET(new NextRequest(`http://localhost/x?certificateId=${r.certificateId}`, { headers: { 'x-certificate-grant': ok.body.grant as string } }), { params: Promise.resolve({ slug: ev.a }) })
    expect([withGrant.status, await withGrant.json()]).toEqual([200, { hasPhoto: false, url: null }])
  }, T)
})
