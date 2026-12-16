// The Certificate Center without an account: the REAL lookup, photo-session, photo, file and personalized routes, the REAL
// capability and grant crypto, the REAL proofs, limits, image check and cleanup, over an in-memory store.
//
// TWO RULES ARE PINNED HERE.
//   1. Anyone who finds a certificate can download it without signing in. It never waits for the photo part, and never
//      contains the attendee's photo.
//   2. The photo — adding, replacing, removing, viewing, or a PDF that contains it — opens only with this certificate's own
//      ticket code, or for the signed-in owner.

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'
import { readFileSync } from 'node:fs'

type Doc = Record<string, unknown>
const h = vi.hoisted(() => ({
  db: new Map<string, Record<string, unknown>>(), objects: new Map<string, Uint8Array>(), queue: Promise.resolve() as Promise<unknown>,
  session: null as null | { normalizedEmail: string }, sessionReads: 0, requireVerification: true, template: null as unknown,
  renders: [] as { attendeePhotoKeyOverride?: string; withoutPhoto?: boolean }[], renderOk: true, failCommit: false, uploadsOff: false,
}))

vi.mock('@/lib/env', () => ({ TICKET_SECRET: 'ticket-secret-for-tests', ATTENDEE_SESSION_SECRET: 'attendee-session-secret-0123456789-abcdef' }))
vi.mock('firebase-admin/firestore', () => ({ FieldValue: { serverTimestamp: () => new Date(), increment: (n: number) => n, delete: () => '__DELETE__' } }))
vi.mock('@/lib/firebase/admin', () => {
  const read = (d?: Doc) => d && Object.fromEntries(Object.entries(d).map(([k, v]) => [k, v instanceof Date ? { toMillis: () => v.getTime(), toDate: () => v } : v]))
  const ref = (path: string) => ({
    path, id: path.split('/')[1],
    get: async () => ({ exists: h.db.has(path), data: () => read(h.db.get(path)) }),
    set: async (d: Doc) => { h.db.set(path, { ...d }) },
    update: async (d: Doc) => {
      if (!h.db.has(path)) throw new Error('not found')
      h.db.set(path, Object.fromEntries(Object.entries({ ...h.db.get(path), ...d }).filter(([, v]) => v !== '__DELETE__')))
    },
    delete: async () => { h.db.delete(path) },
  })
  const collection = (col: string) => {
    const tests: ((d: Doc) => boolean)[] = []
    let max = Infinity
    const query = {
      where: (f: string, op: string, v: unknown) => {
        tests.push(d => op === 'in' ? (v as unknown[]).includes(d[f]) : op === '<=' ? (d[f] as Date) <= (v as Date) : d[f] === v)
        return query
      },
      orderBy: () => query, limit: (n: number) => { max = n; return query },
      get: async () => {
        const rows = [...h.db].filter(([p, d]) => p.startsWith(`${col}/`) && tests.every(t => t(d))).slice(0, max)
        return { empty: !rows.length, docs: rows.map(([p, d]) => ({ id: p.split('/')[1], ref: ref(p), data: () => read(d) })) }
      },
      doc: (id: string) => ref(`${col}/${id}`),
    }
    return query
  }
  return {
    adminAuth: { verifyIdToken: async (t: string) => { if (t === 'organizer') return { uid: 'org' }; throw new Error('bad token') } },
    adminDb: {
      collection,
      // One at a time, like Firestore's own conflict handling; writes land together or not at all.
      runTransaction: (fn: (t: unknown) => Promise<unknown>) => {
        const run = async () => {
          const writes: (() => Promise<unknown>)[] = []
          const out = await fn({
            get: (r: ReturnType<typeof ref>) => r.get(),
            set: (r: ReturnType<typeof ref>, d: Doc) => writes.push(() => r.set(d)),
            update: (r: ReturnType<typeof ref>, d: Doc) => {
              if (h.failCommit && r.path.startsWith('certificates/')) throw new Error('commit failed')
              writes.push(() => r.update(d))
            },
          })
          for (const w of writes) await w()
          return out
        }
        const next = h.queue.then(run, run)
        h.queue = next.catch(() => undefined)
        return next
      },
    },
  }
})
vi.mock('@/lib/certificates/firestore', () => ({
  getCertificate: async (id: string) => h.db.get(`certificates/${id}`) ?? null,
  getSettings: async () => ({ download: { enabled: true, allowAttendee: true, requireVerification: h.requireVerification } }),
  incrementCertificateDownload: async () => undefined,
  getTemplateById: async () => h.template, getActiveTemplate: async () => null,
}))
vi.mock('@/lib/certificates/generate', () => ({
  renderCertificateOnDemand: async (_id: string, opts: { withoutPhoto?: boolean }) => {
    h.renders.push(opts)
    return h.renderOk ? { ok: true, bytes: new Uint8Array([1]), filename: 'x.pdf' } : { ok: false, error: 'render_failed' }
  },
}))
vi.mock('@/features/platform-storage', async orig => {
  const real = await orig<typeof import('@/features/platform-storage')>()
  return {
    ...real,
    storage: {
      exists: async (k: string) => h.objects.has(k),
      delete: async (k: string) => { h.objects.delete(k) },
      copy: async (a: string, b: string) => { if (!h.objects.has(a)) throw new Error('missing'); h.objects.set(b, h.objects.get(a)!) },
      upload: async (a: { type: 'event-certificate'; eventSlug: string; scopeId?: string; id?: string; body: Uint8Array }) => {
        const path = real.buildObjectKey({ type: a.type, eventSlug: a.eventSlug, scopeId: a.scopeId, objectId: a.id ?? real.generateObjectId('image/jpeg') })
        h.objects.set(path, a.body)
        return { metadata: { path } }
      },
      generateSignedUrl: async (a: { path: string }) => `https://storage.example/${a.path}?signed`,
    },
  }
})
vi.mock('@/lib/monitoring/sentry', () => ({ captureError: () => undefined }))
vi.mock('@/lib/uploads/uploadControlServer', () => ({ uploadsRefusal: async () => null }))
vi.mock('@/lib/attendee/auth', () => ({ requireAttendee: async () => { h.sessionReads++; return h.session } }))

import { POST as LOOKUP } from '@/app/api/events/[slug]/certificates/lookup/route'
import { POST as SESSION } from '@/app/api/events/[slug]/certificates/photo/session/route'
import { GET as PHOTO_GET, POST as PHOTO_POST, DELETE as PHOTO_DELETE } from '@/app/api/events/[slug]/certificates/photo/route'
import { GET as FILE } from '@/app/api/certificates/[certificateId]/file/route'
import { GET as PERSONALIZED } from '@/app/api/certificates/[certificateId]/file/personalized/route'
import { createCertificatePhotoGrant } from '@/lib/certificates/photoGrant'
import { signCertificateDownloadCapability, signPhotoDownloadCapability, PHOTO_CAPABILITY_TTL_MS } from '@/lib/certificates/downloadCapability'
import { layoutRevealsTicket } from '@/lib/certificates/photoAccess'
import { PREVIOUS_PHOTO_KEEP_MS } from '@/lib/certificates/photoChange'
import { sweepExpiredCertificatePhotos } from '@/lib/certificates/tempPhotoCleanup'

const SLUG = 'sample-run', A = 'RDC-2026-AAA111', B = 'RDC-2026-BBB222', TEAM = 'RDC-2026-CCC333'
const CODE_A = 'RD-ASHA2345', CODE_B = 'RD-BALA2345', CODE_TEAM = 'RD-TEAM2345', CODE_MEMBER = 'RD-MEMB2345'
const JPEG = new Uint8Array(readFileSync('tests/fixtures/jpeg/browser/chrome-portrait-q85.jpg'))
const PHOTO_AREA = { type: 'image', source: 'attendeePhoto' }
const ownKey = (id: string, name: string) => `events/${SLUG}/certificate-photos/${id}/${name}.jpg`
const storedPdf = (id: string) => `https://storage.example/events/${SLUG}/certificates/${id}.pdf?signed`

const ev = { params: Promise.resolve({ slug: SLUG }) }
let ip = 0
const headers = (more: Record<string, string> = {}) => ({ 'x-forwarded-for': `10.0.${ip >> 8}.${ip & 255}`, 'x-real-ip': `10.0.${ip >> 8}.${ip & 255}`, ...more })
const json = (path: string, body: unknown) => new NextRequest(`http://localhost${path}`, { method: 'POST', headers: headers({ 'content-type': 'application/json' }), body: JSON.stringify(body) })

interface Found { certificateId: string; downloadCapability: string; participantName: string; eventName: string }
const find = async (body: object): Promise<Found[]> => (await (await LOOKUP(json('/lookup', body), ev)).json()).results
const file = (route: typeof FILE, id: string, token: string, more: Record<string, string> = {}) =>
  route(new NextRequest(`http://localhost/api/certificates/${id}/file?token=${encodeURIComponent(token)}`, { headers: headers(more) }), { params: Promise.resolve({ certificateId: id }) })
const openPhoto = (id: string, ticketCode?: string, capability = signCertificateDownloadCapability(id, SLUG)) =>
  SESSION(json('/session', { certificateId: id, capability, ...(ticketCode ? { ticketCode } : {}) }), ev)
const verified = async (id: string, code: string): Promise<{ grant: string; photoCapability: string }> => {
  const res = await openPhoto(id, code)
  expect(res.status).toBe(200)
  return res.json()
}
const photo = (route: typeof PHOTO_POST, id: string, grant: string, body: Uint8Array = JPEG, type = 'image/jpeg', query = '') => {
  const method = route === PHOTO_POST ? 'POST' : route === PHOTO_DELETE ? 'DELETE' : 'GET'
  return route(new NextRequest(`http://localhost/photo?certificateId=${id}${query}`, {
    method, headers: headers({ 'x-certificate-grant': grant, 'content-type': type }), ...(method === 'POST' ? { body: body as BodyInit } : {}),
  }), ev)
}
const view = PHOTO_GET as typeof PHOTO_POST
const cert = (id: string) => h.db.get(`certificates/${id}`)!
const grants = () => [...h.db].filter(([p, d]) => p.startsWith('certificatePhotoGrants/') && d.purpose === 'certificate_photo')
const previous = () => [...h.db].filter(([p]) => p.startsWith('certificatePhotoGrants/previous_')).map(([, d]) => d)
const seedPhoto = (id: string, name = 'original') => { const key = ownKey(id, name); cert(id).attendeePhotoKey = key; h.objects.set(key, JPEG); return key }

beforeEach(() => {
  ip++; h.session = null; h.sessionReads = 0; h.requireVerification = true; h.renders = []; h.renderOk = true; h.failCommit = false
  h.db.clear(); h.objects.clear()
  h.template = { layout: { elements: [PHOTO_AREA, { type: 'text', text: '{{participantName}}' }] } }
  const add = (certificateId: string, n: number, attendeeName: string, attendeeEmail: string, more: Doc = {}) => {
    const fileKey = `events/${SLUG}/certificates/${certificateId}.pdf`
    h.objects.set(fileKey, new Uint8Array([7]))
    h.db.set(`certificates/${certificateId}`, {
      certificateId, eventId: 'd1', eventSlug: SLUG, eventName: 'Sample Run', organizerUid: 'org', status: 'issued', templateId: 't', data: {},
      registrationId: `reg-${n}`, attendeeName, attendeeEmail, verificationToken: String(n).repeat(64), fileKey, fileUrl: null, ...more,
    })
  }
  const reg = (n: number, ticketCode: string, email: string, eventSlug = SLUG) => h.db.set(`registrations/reg-${n}`, { eventSlug, ticketCode, status: 'confirmed', attendee: { email } })
  add(A, 1, 'Asha Rao', 'asha@rd.test');   reg(1, CODE_A, 'asha@rd.test')
  add(B, 2, 'Bala Kumar', 'bala@rd.test'); reg(2, CODE_B, 'bala@rd.test')
  // A team booking: the second member's own certificate, with their own ticket.
  add(TEAM, 3, 'Chitra Devi', 'chitra@rd.test', { memberId: 'reg-3_m2' }); reg(3, CODE_TEAM, 'lead@rd.test')
  h.db.set('registrationMembers/reg-3_m2', { registrationId: 'reg-3', eventSlug: SLUG, ticketCode: CODE_MEMBER })
})

// ─── Rule 1 ────────────────────────────────────────────────────────────────────────

describe('downloading without an account', () => {
  it.each([true, false])('finds and downloads the issued certificate; no attendee session is even read (verification required: %s)', async required => {
    h.requireVerification = required
    const [c] = await find({ email: 'asha@rd.test' })
    expect(c).toMatchObject({ certificateId: A, participantName: 'Asha Rao', eventName: 'Sample Run' })
    const res = await file(FILE, A, c.downloadCapability)
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe(storedPdf(A))
    expect(h.sessionReads).toBe(0)
  })

  it('one venue address: many certificates each get their own allowance, and a refused photo part never blocks the download', async () => {
    const [c] = await find({ email: 'asha@rd.test' })
    for (let i = 0; i < 20; i++) expect((await openPhoto(A)).status).toBe(200)
    expect((await openPhoto(A)).status).toBe(429)
    expect((await openPhoto(B)).status).toBe(200)
    // what the page requests when the photo state is unknown: it hands over to the ordinary file
    const res = await file(PERSONALIZED, A, c.downloadCapability)
    const to = new URL(res.headers.get('location')!)
    expect(to.pathname).toBe(`/api/certificates/${A}/file`)
    expect((await file(FILE, A, to.searchParams.get('token')!)).headers.get('location')).toBe(storedPdf(A))
  })

  it('an added photo is NOT on it — not on either download URL, and not when a cached copy with the photo exists', async () => {
    seedPhoto(A)
    const { photoCapability } = await verified(A, CODE_A)
    expect((await file(PERSONALIZED, A, photoCapability)).headers.get('location')).toContain('/personalized/')   // cached now
    const [c] = await find({ email: 'asha@rd.test' })
    expect(new URL((await file(PERSONALIZED, A, c.downloadCapability)).headers.get('location')!).pathname).toBe(`/api/certificates/${A}/file`)
    expect((await file(FILE, A, c.downloadCapability)).headers.get('location')).toBe(storedPdf(A))
  })

  it('a certificate ISSUED with a photo is served re-drawn without it, once, and then reused', async () => {
    cert(A).data = { attendeePhotoKey: 'events/sample-run/attendee-photos/x' }
    const [c] = await find({ email: 'asha@rd.test' })
    for (let i = 0; i < 2; i++) expect((await file(FILE, A, c.downloadCapability)).headers.get('location')).toMatch(/personalized\/RDC-2026-AAA111__nophoto-/)
    expect(h.renders).toEqual([{ withoutPhoto: true }])
  })

  it('…and is refused, never served with the photo, when that copy cannot be made', async () => {
    cert(A).data = { attendeePhotoKey: 'events/sample-run/attendee-photos/x' }
    h.renderOk = false
    const [c] = await find({ email: 'asha@rd.test' })
    expect((await file(FILE, A, c.downloadCapability)).status).toBe(502)
  })

  it('a revoked certificate stays blocked, with or without proof', async () => {
    const { grant, photoCapability } = await verified(A, CODE_A)
    cert(A).status = 'revoked'
    for (const route of [FILE, PERSONALIZED]) expect((await file(route, A, photoCapability)).status).toBe(410)
    expect((await photo(PHOTO_POST, A, grant)).status).toBe(403)
    expect((await openPhoto(A, CODE_A)).status).toBe(400)
  })
})

// ─── Rule 2 ────────────────────────────────────────────────────────────────────────

describe('with the ticket code, and no account', () => {
  it('adds, views, replaces and removes the photo; the PDF follows each change', async () => {
    const { grant, photoCapability } = await verified(A, CODE_A)
    expect(await (await photo(view, A, grant)).json()).toEqual({ hasPhoto: false, url: null })

    expect((await photo(PHOTO_POST, A, grant)).status).toBe(200)
    const first = cert(A).attendeePhotoKey as string
    expect(first).toContain(`/certificate-photos/${A}/`)
    expect(await (await photo(view, A, grant)).json()).toMatchObject({ hasPhoto: true })
    const withFirst = (await file(PERSONALIZED, A, photoCapability)).headers.get('location')
    expect(h.renders).toEqual([{ attendeePhotoKeyOverride: first }])

    expect((await photo(PHOTO_POST, A, grant)).status).toBe(200)
    const second = cert(A).attendeePhotoKey as string
    expect(second).not.toBe(first)
    expect((await file(PERSONALIZED, A, photoCapability)).headers.get('location')).not.toBe(withFirst)

    expect((await photo(PHOTO_DELETE, A, grant)).status).toBe(200)
    expect(cert(A).attendeePhotoKey).toBeUndefined()
    expect(new URL((await file(PERSONALIZED, A, photoCapability)).headers.get('location')!).pathname).toBe(`/api/certificates/${A}/file`)
    expect(cert(A)).toMatchObject({ attendeePhotoChangedVia: 'ticket_code' })
    expect(previous()).toMatchObject([{ photoKey: first, action: 'replaced', replacedVia: 'ticket_code' }, { photoKey: second, action: 'removed' }])
    expect([...h.objects.keys()].some(k => k.includes('-tmp/'))).toBe(false)
    expect(h.session).toBeNull()
  })

  it('accepts the code as people type it', async () => {
    await verified(A, '  rd-asha 2345 ')
  })

  it('opens the photo PDF even where the organizer requires verification, and only for that certificate', async () => {
    seedPhoto(A); seedPhoto(B)
    const { photoCapability } = await verified(A, CODE_A)
    expect((await file(PERSONALIZED, A, photoCapability)).headers.get('location')).toContain(`/personalized/${A}__`)
    for (const route of [FILE, PERSONALIZED]) expect((await file(route, B, photoCapability)).status).toBe(401)
  })

  it('a team member uses their own code; the booking’s code does not open a member’s certificate', async () => {
    expect((await openPhoto(TEAM, CODE_TEAM)).status).toBe(403)
    const { grant } = await verified(TEAM, CODE_MEMBER)
    expect((await photo(PHOTO_POST, TEAM, grant)).status).toBe(200)
    // …and that permission is for that one certificate
    for (const id of [A, B]) expect((await photo(PHOTO_POST, id, grant)).status).toBe(401)
  })
})

describe('without proof the photo part stays closed', () => {
  it.each([{ email: 'asha@rd.test' }, { bibNumber: '1042' }, { mobile: '9876543210' }])('a lookup by %o mints nothing and reveals nothing about the photo', async by => {
    seedPhoto(A)
    if (!('email' in by)) cert(A).data = {}
    const res = await openPhoto(A)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ verified: false, photoSupported: true, ticketCodeAllowed: true })
    expect(grants()).toEqual([])
  })

  it('a wrong code, another attendee’s code, a bib, an email and the certificate number are all refused in the same words', async () => {
    const seen = new Set<string>()
    for (const guess of ['RD-WRONG234', CODE_B, '1042', 'asha@rd.test', A]) {
      const res = await openPhoto(A, guess)
      expect(res.status, guess).toBe(403)
      seen.add(await res.text())
    }
    expect(seen.size).toBe(1)
    expect(grants()).toEqual([])
  })

  it('refuses when the ticket belongs to another event, is missing, or has no code', async () => {
    const reg = h.db.get('registrations/reg-1')!
    reg.eventSlug = 'another-event'; expect((await openPhoto(A, CODE_A)).status).toBe(403)
    reg.eventSlug = SLUG; reg.ticketCode = ''; expect((await openPhoto(A, CODE_A)).status).toBe(403)
    h.db.delete('registrations/reg-1'); expect((await openPhoto(A, CODE_A)).status).toBe(403)
  })

  it.each(['{{ticketCode}}', 'Ref {{ registrationId }}'])('refuses the right code when the design prints it (%s); signing in still works', async text => {
    h.template = { layout: { elements: [PHOTO_AREA, { type: 'text', text }] } }
    const res = await openPhoto(A, CODE_A)
    expect(res.status).toBe(403)
    expect(await res.json()).toMatchObject({ verified: false, photoSupported: true, ticketCodeAllowed: false })
    h.session = { normalizedEmail: 'asha@rd.test' }
    expect(await (await openPhoto(A)).json()).toMatchObject({ verified: true })
    expect(layoutRevealsTicket({ version: 1, canvas: { width: 1, height: 1, unit: 'px' }, elements: [] } as never)).toBe(false)
  })

  it('the lookup’s download token is no permission: not to view, add or remove, in the header or the URL', async () => {
    const key = seedPhoto(A)
    const token = signCertificateDownloadCapability(A, SLUG)
    for (const route of [view, PHOTO_POST, PHOTO_DELETE]) {
      expect((await photo(route, A, token)).status).toBe(401)
      expect((await photo(route, A, '', JPEG, 'image/jpeg', `&token=${encodeURIComponent(token)}`)).status).toBe(401)
      expect((await photo(route, A, '', JPEG, 'image/jpeg', `&token=${encodeURIComponent(signPhotoDownloadCapability(A, SLUG))}`)).status).toBe(401)
    }
    expect(cert(A).attendeePhotoKey).toBe(key)
  })

  it('a permission minted before this rule existed opens nothing on its own', async () => {
    const key = seedPhoto(A)
    const old = await createCertificatePhotoGrant({ certificateId: A, registrationId: 'reg-1', eventSlug: SLUG })
    for (const route of [view, PHOTO_POST, PHOTO_DELETE]) expect((await photo(route, A, old)).status).toBe(401)
    expect(cert(A).attendeePhotoKey).toBe(key)
  })

  it('an expired or forged permission is refused', async () => {
    const { grant } = await verified(A, CODE_A)
    expect((await photo(PHOTO_POST, A, `${grant.slice(0, -1)}${grant.endsWith('0') ? '1' : '0'}`)).status).toBe(401)
    grants()[0][1].expiresAt = new Date(Date.now() - 1)
    expect((await photo(PHOTO_POST, A, grant)).status).toBe(401)
  })

  it('an expired or forged photo download says so instead of quietly dropping the photo', async () => {
    h.requireVerification = false
    seedPhoto(A)
    const now = signPhotoDownloadCapability(A, SLUG)
    for (const token of [signPhotoDownloadCapability(A, SLUG, Date.now() - PHOTO_CAPABILITY_TTL_MS - 1), `${now.slice(0, -1)}${now.endsWith('0') ? '1' : '0'}`, signPhotoDownloadCapability(A, 'another-event'), 'photo.1.x']) {
      for (const route of [FILE, PERSONALIZED]) {
        const res = await file(route, A, token)
        expect(res.status).toBe(401)
        expect((await res.json()).error).toContain('Search for your certificate again')
      }
    }
  })

  it('guessing is cut off per certificate, whatever address it comes from — even for the right code', async () => {
    for (let i = 0; i < 10; i++) { ip++; expect((await openPhoto(A, `RD-GUESS${i}23`)).status).toBe(403) }
    ip++
    const res = await openPhoto(A, CODE_A)
    expect(res.status).toBe(429)
    expect(await res.json()).toMatchObject({ verified: false, photoSupported: true })   // the page keeps working
    await verified(B, CODE_B)                                                             // nobody else is affected
  })
})

describe('the signed-in owner, as before', () => {
  it('needs no code; signing out ends the access at once; a different attendee never gets it', async () => {
    h.session = { normalizedEmail: 'asha@rd.test' }
    const { grant, verified: ok } = await (await openPhoto(A)).json()
    expect(ok).toBe(true)
    expect((await photo(PHOTO_POST, A, grant)).status).toBe(200)
    expect(cert(A)).toMatchObject({ attendeePhotoChangedVia: 'owner_session' })
    expect((await file(PERSONALIZED, A, signCertificateDownloadCapability(A, SLUG))).headers.get('location')).toContain('/personalized/')
    h.session = { normalizedEmail: 'bala@rd.test' }
    expect((await photo(PHOTO_DELETE, A, grant)).status).toBe(403)
    expect(await (await openPhoto(A)).json()).toMatchObject({ verified: false })
    h.session = null
    for (const route of [view, PHOTO_POST, PHOTO_DELETE]) {
      const res = await photo(route, A, grant)
      expect(res.status).toBe(401)
      expect(await res.json()).toEqual({ error: 'verification_required' })
    }
    expect(cert(A).attendeePhotoKey).toBeTruthy()
  })

  it('the organizer, and the certificate’s own permanent link, still get the issued file with its photo', async () => {
    cert(A).data = { attendeePhotoKey: 'events/sample-run/attendee-photos/x' }
    expect((await file(FILE, A, '', { authorization: 'Bearer organizer' })).headers.get('location')).toBe(storedPdf(A))
    expect((await file(FILE, A, '1'.repeat(64))).headers.get('location')).toBe(storedPdf(A))
    expect(h.renders).toEqual([])
  })
})

describe('the current photo is never lost', () => {
  it('two changes at once: the certificate ends on one of them and both older photos are kept', async () => {
    const original = seedPhoto(A)
    const { grant } = await verified(A, CODE_A)
    const done = await Promise.all([photo(PHOTO_POST, A, grant), photo(PHOTO_POST, A, grant)])
    expect(done.map(r => r.status)).toEqual([200, 200])
    const current = cert(A).attendeePhotoKey as string
    const kept = previous().map(d => d.photoKey)
    expect(kept).toHaveLength(2)
    expect(kept).toContain(original)
    expect(kept).not.toContain(current)
    for (const k of [current, ...kept]) expect(h.objects.has(k as string)).toBe(true)
  })

  it('a failed save leaves the old photo and no stray files', async () => {
    const original = seedPhoto(A)
    const { grant } = await verified(A, CODE_A)
    const before = [...h.objects.keys()]
    h.failCommit = true
    expect((await photo(PHOTO_POST, A, grant)).status).toBe(400)
    expect(cert(A).attendeePhotoKey).toBe(original)
    expect([...h.objects.keys()]).toEqual(before)
  })

  it('changes are limited per certificate per day, whatever the address; a refused change changes nothing', async () => {
    const { grant } = await verified(A, CODE_A)
    for (let i = 0; i < 10; i++) { ip++; expect((await photo(PHOTO_POST, A, grant)).status).toBe(200) }
    const current = cert(A).attendeePhotoKey
    ip++
    expect(await (await photo(PHOTO_POST, A, grant)).json()).toEqual({ error: 'too_many_changes' })
    expect((await photo(PHOTO_DELETE, A, grant)).status).toBe(429)
    expect(cert(A).attendeePhotoKey).toBe(current)
  })

  it('a replaced photo is deleted after 30 days, not before, and not if the certificate uses it again', async () => {
    const original = seedPhoto(A)
    const { grant } = await verified(A, CODE_A)
    await photo(PHOTO_POST, A, grant)
    await sweepExpiredCertificatePhotos()
    expect(h.objects.has(original)).toBe(true)
    const kept = previous()[0]
    expect((kept.expiresAt as Date).getTime()).toBeGreaterThan(Date.now() + PREVIOUS_PHOTO_KEEP_MS - 60_000)

    const restored = cert(A).attendeePhotoKey
    cert(A).attendeePhotoKey = original                       // put back by hand
    kept.expiresAt = new Date(0)
    await sweepExpiredCertificatePhotos()
    expect(h.objects.has(original)).toBe(true)
    expect(previous()).toEqual([])

    h.db.set('certificatePhotoGrants/previous_x', { ...kept }); cert(A).attendeePhotoKey = restored
    await sweepExpiredCertificatePhotos()
    expect(h.objects.has(original)).toBe(false)
    expect(h.objects.has(restored as string)).toBe(true)
  })

  it('the cleanup never deletes another certificate’s photo, a ticket photo or a certificate', async () => {
    const other = seedPhoto(B)
    const keys = [other, `events/${SLUG}/attendee-photos/reg-1/x.jpg`, `events/${SLUG}/certificates/${A}.pdf`]
    keys.forEach((photoKey, i) => {
      h.objects.set(photoKey, JPEG)
      h.db.set(`certificatePhotoGrants/previous_${i}`, { purpose: 'certificate_photo_previous', certificateId: A, eventSlug: SLUG, photoKey, expiresAt: new Date(0) })
    })
    expect(await sweepExpiredCertificatePhotos()).toMatchObject({ deleted: 0, skipped: 3 })
    for (const k of keys) expect(h.objects.has(k)).toBe(true)
  })
})

it('a bad picture is refused before anything is stored or counted', async () => {
  const { grant } = await verified(A, CODE_A)
  const before = h.objects.size
  const limits = () => [...h.db].filter(([p, d]) => p.startsWith('rateLimits/') && d.scope === 'cert-photo-change-day').length
  expect((await photo(PHOTO_POST, A, grant, new TextEncoder().encode('<svg onload="x"/>'))).status).toBe(415)
  expect((await photo(PHOTO_POST, A, grant, JPEG, 'image/png')).status).toBe(415)
  expect(await (await photo(PHOTO_POST, A, grant, JPEG.slice(0, 4000))).json()).toEqual({ error: 'invalid_image' })
  expect((await photo(PHOTO_POST, A, grant, new Uint8Array(4 * 1024 * 1024 + 1))).status).toBe(413)
  expect(h.objects.size).toBe(before)
  expect(limits()).toBe(0)
})

describe('someone else’s certificate', () => {
  it('an unknown identifier finds nothing; one certificate’s access never opens another’s', async () => {
    expect(await find({ email: 'nobody@rd.test' })).toEqual([])
    const [c] = await find({ email: 'asha@rd.test' })
    for (const token of [c.downloadCapability, '', 'garbage']) {
      expect((await file(FILE, B, token)).status).toBe(403)
      expect((await file(PERSONALIZED, B, token)).status).toBe(403)
    }
    expect((await openPhoto(B, CODE_B, c.downloadCapability)).status).toBe(400)
  })
})

describe('the certificate’s permanent key (attendee-account links)', () => {
  const KEY_A = '1'.repeat(64)
  beforeEach(() => { seedPhoto(A); seedPhoto(B); for (const id of [A, B]) cert(id).data = { attendeePhotoKey: 'events/sample-run/attendee-photos/x' } })

  it('opens its own certificate, with its photo, on both download URLs', async () => {
    expect((await file(FILE, A, KEY_A)).headers.get('location')).toBe(storedPdf(A))
    expect((await file(PERSONALIZED, A, KEY_A)).headers.get('location')).toContain(`/personalized/${A}__`)
  })

  it('is worthless on another certificate, altered, or missing: refused, or at most the certificate without a photo', async () => {
    cert(TEAM).verificationToken = null                       // a record that never had a key must not match an empty one
    cert(TEAM).data = { attendeePhotoKey: 'events/sample-run/attendee-photos/x' }
    const attempts: [string, string][] = [[B, KEY_A], [A, KEY_A.slice(1)], [A, `${KEY_A.slice(0, -1)}2`], [A, `${KEY_A}1`], [A, ''], [TEAM, ''], [TEAM, 'null']]
    for (const [id, token] of attempts) for (const route of [FILE, PERSONALIZED]) expect((await file(route, id, token)).status, `${id} ${token.length}`).toBe(403)
    h.requireVerification = false
    for (const [id, token] of attempts) {
      expect((await file(FILE, id, token)).headers.get('location')).toContain(`${id}__nophoto-`)
      expect(new URL((await file(PERSONALIZED, id, token)).headers.get('location')!).pathname).toBe(`/api/certificates/${id}/file`)
    }
  })

  it('stops working when the certificate is revoked or deleted', async () => {
    cert(A).status = 'revoked'
    for (const route of [FILE, PERSONALIZED]) expect((await file(route, A, KEY_A)).status).toBe(410)
    h.db.delete(`certificates/${A}`)
    for (const route of [FILE, PERSONALIZED]) expect((await file(route, A, KEY_A)).status).toBe(404)
  })

  it('is no permission for the photo itself, and no public answer contains it', async () => {
    for (const route of [view, PHOTO_POST, PHOTO_DELETE]) expect((await photo(route, A, KEY_A)).status).toBe(401)
    expect((await openPhoto(A, undefined, KEY_A)).status).toBe(400)
    const answers = [await LOOKUP(json('/lookup', { email: 'asha@rd.test' }), ev), await openPhoto(A), await openPhoto(A, CODE_A)]
    for (const res of answers) expect(await res.text()).not.toContain(KEY_A)
  })
})

describe('the page', () => {
  const src = readFileSync('app/events/[slug]/certificates/CertificateCenterClient.tsx', 'utf8').replace(/\r\n/g, '\n')
  it('every way the photo session can fail settles the download instead of leaving it disabled', () => {
    const open = src.slice(src.indexOf('const open = async'), src.indexOf('void Promise.all(results.map'))
    expect(open).toContain("if (!body || typeof body.photoSupported !== 'boolean') return unavailable()")
    expect(open).toContain('if (has === null) return unavailable()')
    expect(open).toMatch(/catch \{[^}]*unavailable\(\)/)
    const request = src.slice(src.indexOf('async function openPhotoSession'), src.indexOf('function entryFrom'))
    expect(request).toContain('AbortSignal.timeout(')
    expect(request).toMatch(/catch \{\s*return null/)
  })
  it('shows the photo card only after the proof; before it, the code form, which says the download needs neither', () => {
    expect(src).toMatch(/\{p\.verified \? \(\s*<AttendeePhotoCard/)
    const form = readFileSync('components/certificates/PhotoTicketCheck.tsx', 'utf8')
    expect(form).toContain('You can download the certificate without a photo at any time.')
  })
  it('the code is never stored or put in a URL', () => {
    const both = src + readFileSync('components/certificates/PhotoTicketCheck.tsx', 'utf8')
    expect(both).not.toMatch(/localStorage|sessionStorage|[?&]ticketCode=/)
  })
})
