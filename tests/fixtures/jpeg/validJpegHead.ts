// Task 1.1 P2 · A SYNTHETIC, structurally valid JPEG header for tests that stub object storage.
//
// Since P2, /uploads/complete parses each stored rendition's header and refuses anything that is not
// a well-formed, metadata-free JPEG within the bound profile's edge. Suites that used to stand a
// bare signature (FF D8 FF E0) in for "a valid JPEG" use this instead: SOI, JFIF APP0, one DQT, a
// baseline 3-component 100×80 frame and the SOS header (no real entropy data — nothing decodes it).

const seg = (marker: number, payload: number[]) => [0xff, marker, ((payload.length + 2) >> 8) & 0xff, (payload.length + 2) & 0xff, ...payload]
const ascii = (s: string) => Array.from(s, c => c.charCodeAt(0))

export const VALID_JPEG_WIDTH = 100
export const VALID_JPEG_HEIGHT = 80

export const VALID_JPEG_HEAD = new Uint8Array([
  0xff, 0xd8,
  ...seg(0xe0, [...ascii('JFIF\0'), 1, 1, 0, 0, 1, 0, 1, 0, 0]),
  ...seg(0xdb, [0, ...new Array(64).fill(1)]),
  ...seg(0xc0, [8, 0, VALID_JPEG_HEIGHT, 0, VALID_JPEG_WIDTH, 3, 1, 0x11, 0, 2, 0x11, 0, 3, 0x11, 0]),
  ...seg(0xda, [3, 1, 0, 2, 0x11, 3, 0x11, 0, 63, 0]),
  0x00, 0xff, 0xd9,
])
