// CERT-P2 — names in the Indian languages and Urdu: complete, shaped by the font's rules, and in reading order.
// How the letters look was checked on rendered PDFs; these tests keep the rules that produce it.

import { describe, it, expect } from 'vitest'
import { PDFDocument } from 'pdf-lib'
import { pageContent, PNG, layoutOf, textEl, hexOf } from '../helpers/certificateDesign'
import { renderCertificatePdf } from '@/lib/certificates/render'
import { CertificateTextError } from '@/lib/certificates/certificateText'
import { complexTextLayout, isolated, isolateLines, type LinePart } from '@/lib/certificates/scriptText'
import { generateCertificatePdf } from '@/lib/certificates/pdf'
import { shapeIndicWords } from '@/lib/tickets/indicText'

const NAMES: Record<string, string[]> = {
  Telugu:    ['వెంకటేశ్వర్లు', 'శ్రీనివాస్', 'కృష్ణమూర్తి', 'లక్ష్మి', 'దుర్గాప్రసాద్', 'స్ఫూర్తి'],
  Kannada:   ['ಕೃಷ್ಣಮೂರ್ತಿ', 'ಲಕ್ಷ್ಮೀ', 'ಶ್ರೀನಿವಾಸ', 'ಜ್ಞಾನೇಶ್ವರಿ', 'ಸಿದ್ದರಾಮಯ್ಯ'],
  Malayalam: ['കൃഷ്ണൻകുട്ടി', 'ലക്ഷ്മി', 'ശ്രീജിത്ത്', 'ഉണ്ണികൃഷ്ണൻ', 'ജോസഫ്'],
  Bengali:   ['অনির্বাণ', 'চট্টোপাধ্যায়', 'লক্ষ্মী', 'জ্যোৎস্না', 'মৈত্রেয়ী'],
  Gujarati:  ['કૃષ્ણકાંત', 'લક્ષ્મીબેન', 'શ્રદ્ધા', 'ધર્મેન્દ્ર', 'સૌરાષ્ટ્ર'],
  Punjabi:   ['ਗੁਰਪ੍ਰੀਤ', 'ਸਿੰਘ', 'ਅੰਮ੍ਰਿਤਪਾਲ', 'ਮੱਖਣ', 'ਸ਼ਮਸ਼ੇਰ'],
  Odia:      ['କୃଷ୍ଣଚନ୍ଦ୍ର', 'ଲକ୍ଷ୍ମୀପ୍ରିୟା', 'ଜଗନ୍ନାଥ', 'ସୌମ୍ୟରଞ୍ଜନ', 'ଓଡ଼ିଆ'],
  Marathi:   ['ज्ञानेश्वर', 'बाळासाहेब', 'कुलकर्णी', 'ऱ्हाटकर', 'ॲड.'],
  Hindi:     ['प्रिया', 'शर्मा', 'ज़ाकिर', 'हर्षवर्धन'],
  Tamil:     ['கிருஷ்ணமூர்த்தி', 'லக்ஷ்மி', 'சௌந்தர்யா', 'கொளஞ்சி'],
  Urdu:      ['محمد', 'عبدالرحمٰن', 'فاطمہ', 'پرویز', 'ٹیپو', 'ڈاکٹر', 'ضیاءُالحق'],
}
const layout = async (line: string, bold = false) => (await complexTextLayout(line, { bold }))(line)
const path = (p: LinePart) => { if (p.kind !== 'path') throw new Error(`expected outlines, got ${p.kind}`); return p }
const words = (ps: LinePart[]) => ps.filter(p => p.kind !== 'space').map(p => (p.kind === 'text' ? p.text : path(p).d))
const one = async (w: string, text = w) => path((await (await complexTextLayout(text, {}))(w))[0])

const render = (participantName: string, el: object = {}, content = '{{participantName}}', ctx: object = {}) => renderCertificatePdf({
  templateBytes: PNG, templateType: 'png', dimensions: { width: 800, height: 600, unit: 'px' }, context: { participantName, ...ctx },
  verifyUrl: 'https://example.com/v', layout: layoutOf(textEl('n', content, el)), assets: new Map(),
})

describe.each(Object.entries(NAMES))('%s', (_lang, names) => {
  it.each([false, true])('every name is drawn whole (bold: %s)', async bold => {
    for (const n of names) {
      const parts = await layout(n.normalize('NFC'), bold)
      const outlines = parts.filter(p => p.kind === 'path').map(path)
      expect(outlines.length, n).toBeGreaterThan(0)
      for (const p of outlines) { expect(p.missing, n).toEqual([]); expect(p.d.length, n).toBeGreaterThan(40); expect(p.widthEm, n).toBeGreaterThan(0.3) }
    }
  })
  it('renders in a certificate, beside a Latin name', async () => {
    const page = await pageContent(await render(`${names[0]} Kumar`))
    expect(page).toContain(hexOf('Kumar'))
    expect(page.match(/ [cvyql]\n/g)!.length).toBeGreaterThan(20)
  })
})

describe('shaping', () => {
  it.each([
    ['conjunct (Telugu)', 'క్ష', ['క', 'ష']], ['conjunct (Kannada)', 'ಕ್ಷ', ['ಕ', 'ಷ']], ['conjunct (Malayalam)', 'ന്ന', ['ന', 'ന']],
    ['conjunct (Bengali)', 'ক্ষ', ['ক', 'ষ']], ['conjunct (Gujarati)', 'ક્ષ', ['ક', 'ષ']], ['conjunct (Odia)', 'କ୍ଷ', ['କ', 'ଷ']],
    ['joined letters (Urdu)', 'بب', ['ب', 'ب']],
  ])('%s is not the letters side by side', async (_n, joined, letters) => {
    const apart = (await Promise.all(letters.map(l => one(l)))).reduce((s, p) => s + p.widthEm, 0)
    expect((await one(joined)).widthEm).toBeLessThan(apart)
  })
  it('a vowel sign typed after its consonant is drawn before it where the script says so', async () => {
    for (const [syllable, letter] of [['কি', 'ক'], ['ਕਿ', 'ਕ'], ['કિ', 'ક'], ['കെ', 'ക'], ['कि', 'क']]) {
      const alone = (await one(letter)).d
      expect((await one(syllable)).d.startsWith(alone), syllable).toBe(false)
    }
  })
  it('Tamil and Hindi look exactly as they did with the earlier engine', async () => {
    const points = (d: string) => d.split(/(?=M)/).map(sub => {
      const s = sub.replace(/Z/g, ''), at = /^M(-?\d+ -?\d+)/.exec(s)![1]
      return s.endsWith(`L${at}`) ? s.slice(0, -at.length - 1) : s      // one engine writes the closing line out
    })
    for (const bold of [false, true]) for (const n of [...NAMES.Tamil, ...NAMES.Hindi]) {
      const [before] = (await shapeIndicWords(n, { bold }))!.flat(), now = path((await layout(n, bold))[0])
      if (before.kind !== 'path') throw new Error('not shaped')
      expect(points(now.d), n).toEqual(points(before.d))
      expect(now.widthEm).toBeCloseTo(before.widthEm, 6)
    }
  })
})

describe('reading order', () => {
  const M = 'محمد', K = 'خان'
  it('Urdu words run right to left; Latin words among them keep their own order', async () => {
    const text = `${M} Ali Raza ${K}`
    const [m, k] = [(await one(M, text)).d, (await one(K, text)).d]
    expect(words(await layout(text))).toEqual([k, 'Ali', 'Raza', m])
  })
  it('an Urdu name inside an English sentence leaves the sentence in order', async () => {
    const text = `Awarded to ${isolated(`${M} ${K}`)} (Bib 42), 2026`
    const [m, k] = [(await one(M, text)).d, (await one(K, text)).d]
    expect(words(await layout(text))).toEqual(['Awarded', 'to', k, m, '(Bib', '42),', '2026'])
  })
  it('digits are not reversed, and brackets around Urdu face the right way', async () => {
    const text = `${M} (42) ${K}`
    expect(words(await layout(text)).filter(w => w.length < 5).join('')).toBe('(42)')
  })
  it('a wrapped value stays one value on every line', () => {
    expect(isolateLines(['\u2068a', 'b\u2069 c', 'd'])).toEqual(['\u2068a\u2069', '\u2068b\u2069 c', 'd'])
  })
  it('a right-aligned Urdu name ends where a Latin one does', async () => {
    const left = (page: string) => Math.min(...[...page.matchAll(/1 0 0 1 (-?[\d.]+) -?[\d.]+ (?:cm|Tm)/g)].map(m => Number(m[1])).filter(Boolean))
    const [l, c, r] = await Promise.all(['left', 'center', 'right'].map(async align => left(await pageContent(await render(M, { align, width: 0.9 })))))
    expect(c - l).toBeCloseTo(r - c, 1)
  })
})

describe('refusals and older certificates', () => {
  it('names only the characters that cannot be printed', async () => {
    const err = await render('తెలుగు 明').catch(e => e)
    expect(err).toBeInstanceOf(CertificateTextError)
    expect(err.characters).toEqual(['明'])
    expect(err.message).toMatch(/Telugu, Kannada, Malayalam, Bengali, Gujarati, Punjabi, Odia or Urdu/)
  })
  it('a code point its script’s font does not have is refused, not left out', async () => {
    const err = await render('వెంకట\u0C0D').catch(e => e)
    expect(err).toBeInstanceOf(CertificateTextError)
    expect(err).toMatchObject({ field: 'participantName', characters: ['\u0C0D'] })
  })
  it('the first version’s certificate prints an Indian name instead of a blank, and Latin ones as before', async () => {
    const pdf = (attendeeName: string) => generateCertificatePdf(
      { title: 'Certificate', subtitle: 'This certifies', issuedBy: 'Club', signatoryName: '', signatoryDesignation: '', type: 'participation', enabled: true } as never,
      { certificateId: 'RDC-2026-ABCDEF', attendeeName, eventName: 'చెన్నై Run', eventDate: '' } as never, 'https://example.com/v', '1 June 2026')
    const telugu = await pageContent(await pdf('వెంకటేశ్వర్లు')), blank = await pageContent(await pdf(''))
    expect(telugu.length).toBeGreaterThan(blank.length + 1000)
    expect(await pageContent(await pdf('Asha Rao'))).toContain(hexOf('Asha Rao'))
    expect((await PDFDocument.load(await pdf('محمد'))).getPageCount()).toBe(1)
  })
})
