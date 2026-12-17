// Takes the ticket picture back out of an organizer-branded ticket PDF (test helper). Null ⇒ the standard design.

import { createRequire } from 'node:module'
import { inflateSync } from 'node:zlib'
import { PDFDocument, PDFName, PDFNumber, PDFRawStream } from 'pdf-lib'

const { PNG } = createRequire(import.meta.url)('pngjs') as { PNG: (new (o: { width: number; height: number }) => { data: Buffer }) & { sync: { write(p: unknown): Buffer } } }

export async function ticketPdfImage(pdf: Uint8Array): Promise<Uint8Array | null> {
  const doc = await PDFDocument.load(pdf)
  for (const [, o] of doc.context.enumerateIndirectObjects()) {
    if (!(o instanceof PDFRawStream) || o.dict.get(PDFName.of('Subtype')) !== PDFName.of('Image')) continue
    const n = (k: string) => (o.dict.get(PDFName.of(k)) as PDFNumber).asNumber()
    const width = n('Width'), height = n('Height')
    if (width !== 1080 || height !== 1350) continue
    const raw = inflateSync(o.contents), png = new PNG({ width, height })
    if (raw.length !== width * height * 3) continue                       // the transparency mask
    for (let i = 0; i < width * height; i++) { raw.copy(png.data, i * 4, i * 3, i * 3 + 3); png.data[i * 4 + 3] = 255 }
    return new Uint8Array(PNG.sync.write(png))
  }
  return null
}
