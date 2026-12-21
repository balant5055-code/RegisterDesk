// Small certificate designs for tests: a real PNG, layouts, and what a rendered PDF page draws.

import zlib from 'node:zlib'
import { PDFDocument } from 'pdf-lib'

/** A real 4×4 PNG. */
export const PNG = new Uint8Array(Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAEElEQVR4nGP4DwcMpHEAJWwX6dUNPfYAAAAASUVORK5CYII=', 'base64'))

export const textEl = (id: string, content: string, over: Record<string, unknown> = {}) => ({
  id, type: 'text', x: 0.05, y: 0.3, w: 0.9, h: 0.12, zIndex: 1, content, fontFamily: 'helvetica', fontSizeFrac: 0.06,
  weight: 'normal', color: '#111111', align: 'center', ...over,
})
export const imageEl = (id: string, assetUrl: string, role = 'image') => ({
  id, type: 'image', x: 0.1, y: 0.7, w: 0.1, h: 0.1, zIndex: 2, assetUrl, fit: 'contain', role,
})
export const layoutOf = (...elements: object[]) => ({ version: 1, canvas: { width: 800, height: 600, unit: 'px' }, elements }) as never

/** Page 0's drawing operators, decompressed. */
export async function pageContent(bytes: Uint8Array): Promise<string> {
  const doc = await PDFDocument.load(bytes)
  const contents = doc.getPage(0).node.Contents() as unknown as { asArray?: () => unknown[] } | undefined
  const refs = contents?.asArray ? contents.asArray() : [contents]
  return refs.map(ref => {
    const obj = doc.context.lookup(ref as never) as unknown as { getContents?: () => Uint8Array } | undefined
    const raw = obj?.getContents?.()
    if (!raw) return ''
    try { return zlib.inflateSync(Buffer.from(raw)).toString('latin1') } catch { return Buffer.from(raw).toString('latin1') }
  }).join('\n')
}

/** Standard-font text is written as hex in the page content, so a plain phrase can be looked for there. */
export const hexOf = (s: string) => Buffer.from(s, 'latin1').toString('hex').toUpperCase()
