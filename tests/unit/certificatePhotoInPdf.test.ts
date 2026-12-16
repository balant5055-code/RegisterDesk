// The REAL renderer: is the photo in the PDF exactly when it should be? (Who gets which PDF: certificatePublicDownload.test.ts.)

import { it, expect, vi, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { deflateSync, crc32 } from 'node:zlib'
import { PDFDocument, PDFName, PDFRawStream } from 'pdf-lib'

const h = vi.hoisted(() => ({ objects: new Map<string, Uint8Array>(), cert: {} as Record<string, unknown>, template: {} as Record<string, unknown> }))
vi.mock('@/lib/firebase/admin', () => ({ adminDb: {}, adminAuth: {} }))
vi.mock('@/lib/certificates/firestore', () => ({ getCertificate: async () => h.cert, getTemplateById: async () => h.template, getActiveTemplate: async () => h.template }))
vi.mock('@/lib/monitoring/sentry', () => ({ captureError: () => undefined }))
vi.mock('@/features/platform-storage', async orig => ({
  ...(await orig<object>()),
  storage: { download: async (k: string) => { if (!h.objects.has(k)) throw new Error(`missing ${k}`); return { body: h.objects.get(k)! } } },
}))

import { renderCertificateOnDemand } from '@/lib/certificates/generate'
import { cleanCertificatePhoto } from '@/lib/certificates/photoImage'

const W = 60, H = 42, ADDED = 'events/run/certificate-photos/RDC-2026-AAA111/a.jpg', ISSUED = 'events/run/attendee-photos/r/i.jpg'
function png(): Uint8Array {
  const chunk = (t: string, b: Uint8Array) => { const td = Buffer.concat([Buffer.from(t), b]), n = Buffer.alloc(4), c = Buffer.alloc(4); n.writeUInt32BE(b.length); c.writeUInt32BE(crc32(td)); return Buffer.concat([n, td, c]) }
  const head = Buffer.alloc(13); head.writeUInt32BE(W, 0); head.writeUInt32BE(H, 4); head.set([8, 2, 0, 0, 0], 8)
  return new Uint8Array(Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', deflateSync(Buffer.alloc(H * (1 + W * 3)))), chunk('IEND', Buffer.alloc(0))]))
}
/** JPEG pictures in the PDF, as [width, height]. The template is a PNG, so it is never counted. */
async function photosIn(bytes: Uint8Array): Promise<string[]> {
  const doc = await PDFDocument.load(bytes)
  return doc.context.enumerateIndirectObjects().flatMap(([, o]) => o instanceof PDFRawStream && o.dict.get(PDFName.of('Filter')) === PDFName.of('DCTDecode')
    ? [`${o.dict.get(PDFName.of('Width'))}x${o.dict.get(PDFName.of('Height'))}`] : [])
}
const render = async (opts?: Parameters<typeof renderCertificateOnDemand>[1]) => {
  const r = await renderCertificateOnDemand('RDC-2026-AAA111', opts)
  if (!r.ok) throw new Error(r.error)
  return photosIn(r.bytes)
}

beforeEach(() => {
  const fixture = (f: string) => cleanCertificatePhoto(new Uint8Array(readFileSync(`tests/fixtures/jpeg/browser/${f}`)), 'image/jpeg')!
  h.objects = new Map([['events/run/certificate-templates/t.png', png()], [ADDED, fixture('chrome-portrait-q85.jpg')], [ISSUED, fixture('chrome-thumbnail-q72.jpg')]])
  h.template = {
    templateId: 't', eventId: 'd', organizerUid: 'o', templateType: 'png', fileKey: 'events/run/certificate-templates/t.png', dimensions: { width: W, height: H, unit: 'px' },
    layout: { version: 1, canvas: { width: W, height: H, unit: 'px' }, elements: [{ id: 'p', type: 'image', source: 'attendeePhoto', assetUrl: '', fit: 'contain', x: 0.5, y: 0.1, width: 0.4, height: 0.5, zIndex: 1 }] },
  }
  h.cert = { certificateId: 'RDC-2026-AAA111', status: 'issued', eventId: 'd', organizerUid: 'o', templateId: 't', attendeePhotoKey: ADDED, data: { participantName: 'Asha', attendeePhotoKey: ISSUED } }
})

it('the cleaned upload is drawn on the PDF, instead of the photo it was issued with', async () => {
  const issued = await render(), added = await render({ attendeePhotoKeyOverride: ADDED })
  expect(issued).toHaveLength(1)
  expect(added).toHaveLength(1)
  expect(added).not.toEqual(issued)
})

it('withoutPhoto contains no photo at all, even though the certificate has two', async () => {
  expect(await render({ withoutPhoto: true })).toEqual([])
  expect(await render({ withoutPhoto: true, attendeePhotoKeyOverride: ADDED })).toEqual([])
})
