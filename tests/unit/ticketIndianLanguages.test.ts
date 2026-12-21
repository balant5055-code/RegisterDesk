// CERT-P4 · the WhatsApp QR ticket image in every Indian script the certificate PDFs support (Phase 2), not only Tamil
// and Hindi. The PNG is really rendered (HarfBuzz shaping through lib/certificates/scriptText, the same fonts) and the
// QR really decoded. A script with no bundled font is refused with a clear reason, never drawn blank or as boxes.

import { describe, it, expect } from 'vitest'
import { PNG, decodeTicketQr as decode } from '../emulator/helpers/decodeTicketQr'
import { buildQrValue } from '@/lib/tickets/generate'
import { renderQrTicketPng } from '@/lib/tickets/qrTicketImage'
import { UnsupportedTicketTextError, hasIndicText, shapeIndicWords } from '@/lib/tickets/indicText'
import { drawableText } from '@/lib/tickets/ticketBranding'
import { readFileSync, writeFileSync } from 'node:fs'

const CODE = 'RD-TEST1234'
const QR = buildQrValue('sample-community-conference', 'AbCdEf0123456789xyzQ', CODE)

// Names chosen for conjuncts, vowel signs and reordering, the parts that break when shaping is wrong.
const LANGUAGES = [
  ['Telugu',    'తెలుగు సాంస్కృతిక సమ్మేళనం 2027', 'శ్రీనివాస్ రెడ్డి'],
  ['Kannada',   'ಕನ್ನಡ ಸಾಹಿತ್ಯ ಸಮ್ಮೇಳನ 2027',      'ಶ್ರೀಕಾಂತ್ ಗೌಡ'],
  ['Malayalam', 'മലയാളം സാഹിത്യ സമ്മേളനം 2027',    'ശ്രീക്കുട്ടി നായർ'],
  ['Bengali',   'বাংলা সাহিত্য সম্মেলন ২০২৭',          'শ্রীমতী রায়চৌধুরী'],
  ['Gujarati',  'ગુજરાતી સાહિત્ય સંમેલન 2027',       'શ્રેયા પટેલ'],
  ['Punjabi',   'ਪੰਜਾਬੀ ਸਾਹਿਤ ਸੰਮੇਲਨ 2027',          'ਹਰਪ੍ਰੀਤ ਸਿੰਘ'],
  ['Odia',      'ଓଡ଼ିଆ ସାହିତ୍ୟ ସମ୍ମିଳନୀ 2027',        'ଶ୍ରୀକାନ୍ତ ମିଶ୍ର'],
  ['Urdu',      'اردو ادبی کانفرنس 2027',             'عائشہ صدیقی'],
] as const

/** Dark pixels in the band above the QR where the event name is written. */
function inkAboveQr(bytes: Uint8Array): number {
  const png = PNG.sync.read(Buffer.from(bytes))
  let dark = 0
  for (let y = 40; y < 200; y++) for (let x = 0; x < png.width; x++) if (png.data[(y * png.width + x) * 4] < 128) dark++
  return dark
}

describe('the QR ticket image in Indian languages', () => {
  it.each(LANGUAGES)('%s: every letter has a glyph, the name is drawn, and the QR still scans', async (_lang, eventName, holder) => {
    expect(drawableText(eventName)).toBe(eventName)
    expect(hasIndicText(eventName)).toBe(true)
    const words = await shapeIndicWords(eventName)
    expect(words).not.toBeNull()
    const paths = words!.flat().filter(r => r.kind === 'path')
    expect(paths.length).toBeGreaterThan(0)
    for (const r of paths) { expect(r.kind === 'path' && r.missing).toBeFalsy(); expect(r.kind === 'path' && r.widthEm).toBeGreaterThan(0) }

    const bytes = await renderQrTicketPng({ eventName, ticketCode: CODE, qrValue: QR, holder: { name: holder, position: 'Member 1 of 2' } })
    expect(decode(bytes)).toBe(QR)
    expect(decode(bytes, 360)).toBe(QR)
    if (process.env.QR_SAMPLE_DIR) writeFileSync(`${process.env.QR_SAMPLE_DIR}/${_lang}.png`, bytes)
    expect(inkAboveQr(bytes)).toBeGreaterThan(800)          // text is really there, not a blank band
  }, 60_000)

  it('Tamil and Hindi are unchanged', async () => {
    for (const eventName of ['தமிழ் இலக்கிய மாநாடு', 'हिन्दी सम्मेलन 2027']) {
      const bytes = await renderQrTicketPng({ eventName, ticketCode: CODE, qrValue: QR })
      expect(decode(bytes)).toBe(QR)
      expect(inkAboveQr(bytes)).toBeGreaterThan(800)
    }
  }, 60_000)

  it('a script without a bundled font is refused with a clear reason, and the WhatsApp falls back to the text confirmation', async () => {
    for (const eventName of ['東京マラソン 2027', 'Московский марафон']) {
      expect(drawableText(eventName)).toBeNull()
      await expect(renderQrTicketPng({ eventName, ticketCode: CODE, qrValue: QR })).rejects.toBeInstanceOf(UnsupportedTicketTextError)
    }
    const prep = readFileSync('lib/registrations/whatsappTicketQr.ts', 'utf8')
    expect(prep).toContain("err.name === 'UnsupportedTicketTextError' ? err.message : 'QR ticket image could not be generated'")
    expect(new UnsupportedTicketTextError().message).toMatch(/\S/)
  }, 60_000)
})
