// CERT-P2 — fonts, template validation, run outcomes and settings, without a database.
// Versions, jobs and credits on real Firestore: tests/emulator/certificateTemplateSafety.emu.test.ts.

import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { PDFDocument } from 'pdf-lib'
import { PNG, hexOf, imageEl, layoutOf, pageContent, textEl } from '../helpers/certificateDesign'

const files = vi.hoisted(() => new Map<string, Uint8Array>())
vi.mock('@/features/platform-storage', async orig => ({
  ...(await orig<typeof import('@/features/platform-storage')>()),
  storage: { download: async (k: string) => { const b = files.get(k); if (!b) throw new Error('missing'); return { body: b } } },
}))
vi.mock('@/lib/certificates/urlGuard', async orig => ({
  ...(await orig<typeof import('@/lib/certificates/urlGuard')>()),
  safeFetchBytes: async (u: string) => { const b = files.get(u); if (!b) throw new Error('missing'); return b },
}))
vi.mock('@/lib/monitoring/sentry', () => ({ captureError: () => {}, captureFinancialError: () => {} }))

import { renderCertificatePdf, CertificateImageError } from '@/lib/certificates/render'
import { CertificateTextError } from '@/lib/certificates/certificateText'
import { checkTemplateForGeneration, templateDesignIssues } from '@/lib/certificates/templateValidation'
import { designHash } from '@/lib/certificates/templateVersions'
import { certificateJobOutcome } from '@/lib/certificates/jobOutcome'
import { generationQuestion, DIFFERENT_TYPE_CODE } from '@/lib/certificates/generationConfirm'
import { certificateJobCapacityDecision } from '@/lib/certificates/capacity'
import { certificatesSwitchedOff, type CertificateTemplateDoc } from '@/lib/certificates/types'

const render = (participantName: string, o: { el?: object; lenient?: boolean; extra?: object[]; assets?: Map<string, Uint8Array> } = {}) => renderCertificatePdf({
  templateBytes: PNG, templateType: 'png', dimensions: { width: 800, height: 600, unit: 'px' }, context: { participantName },
  verifyUrl: 'https://example.com/v', layout: layoutOf(textEl('n', '{{participantName}}', o.el), ...(o.extra ?? [])),
  assets: o.assets ?? new Map(), lenient: o.lenient,
})
const fontCount = async (bytes: Uint8Array) => (Buffer.from(await (await PDFDocument.load(bytes)).save({ useObjectStreams: false })).toString('latin1').match(/\/FontFile2/g) ?? []).length

describe('names in every supported script', () => {
  it.each(['தமிழ் Kumar', 'பிரியா சர்மா'])('Tamil is drawn as shaped outlines: %s', async name => {
    const page = await pageContent(await render(name))
    expect(page.match(/ [cvyql]\n/g)?.length ?? 0).toBeGreaterThan(20)   // curves of the letters
    if (name.includes('Kumar')) expect(page).toContain(hexOf('Kumar'))
  })
  it('Hindi / Devanagari is drawn as shaped outlines, bold too', async () => {
    const normal = await pageContent(await render('प्रिया शर्मा'))
    const bold   = await pageContent(await render('प्रिया शर्मा', { el: { weight: 'bold' } }))
    expect(normal.match(/ [cvyql]\n/g)!.length).toBeGreaterThan(20)
    expect(bold).not.toBe(normal)
  })
  it('accented Latin outside the standard font uses the bundled font, and drops no letter', async () => {
    const bytes = await render('Łukasz Żak')
    expect(await fontCount(bytes)).toBe(1)
    expect(await pageContent(bytes)).not.toBe(await pageContent(await render('ukasz ak')))
  })
  it('D’Souza and names the standard font has keep the design’s own font', async () => {
    const bytes = await render('D’Souza')
    expect(await fontCount(bytes)).toBe(0)
    expect(await pageContent(bytes)).toContain(hexOf('D') + '92' + hexOf('Souza'))
  })
  it.each(['王小明', 'สมชาย Rao', 'משה', 'Lin 小明', 'తెలుగు 明'])('a name no bundled font can draw is refused, naming the characters: %s', async name => {
    const err = await render(name).catch(e => e)
    expect(err).toBeInstanceOf(CertificateTextError)
    expect(err.field).toBe('participantName')
    expect(err.message).toMatch(/cannot be printed on a certificate/)
  })
  it('a certificate from before the check still renders as it always did', async () => {
    await expect(render('王小明 Wang', { lenient: true })).resolves.toBeInstanceOf(Uint8Array)
  })
})

describe('placed images', () => {
  const sig = imageEl('s', 'https://x.test/sig.png', 'signature')
  it('a missing or unreadable signature stops the certificate and is named', async () => {
    await expect(render('Asha', { extra: [sig] })).rejects.toThrow(/The signature on this template could not be loaded/)
    const bad = new Map([['https://x.test/sig.png', new Uint8Array([1, 2, 3, 4])]])
    const err = await render('Asha', { extra: [sig], assets: bad }).catch(e => e)
    expect(err).toBeInstanceOf(CertificateImageError)
    expect(err.message).toMatch(/not a readable PNG or JPG/)
  })
  it('a good one is drawn', async () => {
    await expect(render('Asha', { extra: [sig], assets: new Map([['https://x.test/sig.png', PNG]]) })).resolves.toBeInstanceOf(Uint8Array)
  })
})

describe('template validation before generation', () => {
  const tpl = (over: object = {}) => ({
    templateId: 't', eventId: 'e', organizerUid: 'o', name: 'T', templateType: 'png', fileKey: 'k.png',
    dimensions: { width: 800, height: 600, unit: 'px' }, layout: layoutOf(textEl('n', '{{participantName}}')), ...over,
  }) as unknown as CertificateTemplateDoc
  files.set('k.png', PNG)

  it('accepts a valid design', async () => {
    await expect(checkTemplateForGeneration(tpl(), { eventName: 'Chennai Run' })).resolves.toEqual({ ok: true })
  })
  it.each<[string, object, RegExp]>([
    ['no design',            { layout: layoutOf() }, /design|builder/i],
    ['no file',              { fileKey: null }, /no stored file/],
    ['unknown variable',     { layout: layoutOf(textEl('n', '{{participantNmae}}')) }, /participantNmae/],
    ['mistyped variable',    { layout: layoutOf(textEl('n', '{{participant name}}')) }, /participant name/],
    ['zero page size',       { dimensions: { width: 0, height: 600, unit: 'px' } }, /page size/],
    ['unsupported font',     { layout: layoutOf(textEl('n', '{{participantName}}', { fontFamily: 'comic' })) }, /font/i],
    ['unsupported element',  { layout: layoutOf({ ...textEl('n', 'x'), type: 'video' }) }, /not valid/],
  ])('refuses %s', (_n, over, message) => {
    expect(templateDesignIssues(tpl(over)).join(' ')).toMatch(message)
  })
  it('refuses a placed image that does not load, a file that is not readable, and a file that is gone', async () => {
    expect(await checkTemplateForGeneration(tpl({ layout: layoutOf(textEl('n', 'x'), imageEl('i', 'https://x.test/none.png', 'logo')) })))
      .toMatchObject({ ok: false, error: expect.stringMatching(/The logo on this template could not be loaded/) })
    files.set('bad.png', new Uint8Array([9, 9, 9, 9, 9]))
    expect(await checkTemplateForGeneration(tpl({ fileKey: 'bad.png' }))).toMatchObject({ ok: false, error: expect.stringMatching(/could not be read/) })
    expect(await checkTemplateForGeneration(tpl({ fileKey: 'gone.png' }))).toMatchObject({ ok: false, error: expect.stringMatching(/could not be loaded/) })
  })
  it('an attendee-photo area is not a missing image', () => {
    const photo = { ...imageEl('p', ''), source: 'attendeePhoto' }
    expect(templateDesignIssues(tpl({ layout: layoutOf(textEl('n', '{{participantName}}'), photo) }))).toEqual([])
  })
})

describe('design identity', () => {
  const d = { templateType: 'png' as const, fileKey: 'k', layout: layoutOf(textEl('a', 'A')) }
  it('changes with the design, not with key order', () => {
    const reordered = JSON.parse(JSON.stringify(d.layout), (_k, v) => v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).reverse()) : v)
    expect(designHash({ ...d, layout: reordered })).toBe(designHash(d))
    expect(designHash({ ...d, layout: layoutOf(textEl('a', 'B')) })).not.toBe(designHash(d))
    expect(designHash({ ...d, fileKey: 'k2' })).not.toBe(designHash(d))
  })
})

describe('what a run is called', () => {
  const job = (results: object | undefined, over: object = {}) => certificateJobOutcome({ status: 'completed', counts: { total: 10, processed: 10, succeeded: 5, failed: 0 }, results, ...over } as never)
  it('never Completed when nothing was made', () => {
    expect(job({ noCredits: 25 }).label).toBe('No certificates generated')
    expect(job({ failed: 3 }).tone).toBe('red')
  })
  it('partial, limited, nothing new, completed', () => {
    expect(job({ created: 10, noCredits: 15 }).label).toBe('Partly completed')
    expect(job({ created: 5, noCredits: 5 }, { limitToCredits: true }).label).toBe('Generated as many as credits allowed')
    expect(job({ created: 5, noCredits: 4, failed: 1 }, { limitToCredits: true }).label).toBe('Partly completed')
    expect(job({ alreadyIssued: 10 }).label).toBe('Nothing new to generate')
    expect(job({ created: 5, alreadyIssued: 5 }).label).toBe('Completed')
  })
  it('the 5-then-5 example: 5 new, 5 already issued, 5 used, 0 left', () => {
    const o = job({ created: 5, alreadyIssued: 5, creditsRemaining: 0 })
    expect(o.lines).toEqual([{ label: 'Newly generated', count: 5, tone: 'good' }, { label: 'Already issued', count: 5, tone: 'neutral' }])
    expect(o.credits).toBe('5 credits used · 0 left when it finished')
  })
  it('a job from before results were recorded is judged by its counts', () => {
    expect(job(undefined)).toMatchObject({ label: 'Completed', credits: null })
    expect(job(undefined, { counts: { total: 25, processed: 25, succeeded: 0, failed: 25 } }).label).toBe('No certificates generated')
  })
})

describe('questions before a run', () => {
  const short = { code: 'CERTIFICATE_CAPACITY_REQUIRED', error: 'x', capacity: { available: 5, required: 10 } }
  it('offers as many as the credits allow, only for a run and only when there are some', () => {
    expect(generationQuestion(short, true)).toMatchObject({ confirmLabel: 'Generate 5 now', accept: { limitToCredits: true } })
    expect(generationQuestion(short, false)).toBeNull()
    expect(generationQuestion({ ...short, capacity: { available: 0, required: 10 } }, true)).toBeNull()
  })
  it('asks about a different certificate type', () => {
    expect(generationQuestion({ code: DIFFERENT_TYPE_CODE, error: 'E' }, true)).toMatchObject({ message: 'E', accept: { confirmDifferentType: true } })
    expect(generationQuestion({ error: 'plain' }, true)).toBeNull()
  })
  it('the server accepts the limited run only while a credit is left', () => {
    const cap = (available: number) => ({ available, purchased: 10, state: 'available' }) as never
    expect(certificateJobCapacityDecision(cap(5), 10).ok).toBe(false)
    expect(certificateJobCapacityDecision(cap(5), 10, true).ok).toBe(true)
    expect(certificateJobCapacityDecision(cap(0), 10, true).ok).toBe(false)
  })
})

describe('settings', () => {
  it('off only when an organizer switched it off (the old default had no effect)', () => {
    expect(certificatesSwitchedOff(null)).toBe(false)
    expect(certificatesSwitchedOff({ enabled: false } as never)).toBe(false)
    expect(certificatesSwitchedOff({ enabled: false, enabledSetByOrganizer: true } as never)).toBe(true)
    expect(certificatesSwitchedOff({ enabled: true, enabledSetByOrganizer: true } as never)).toBe(false)
  })
  it('the panel offers no trigger and promises no automatic email', () => {
    const p = readFileSync('components/certificates/hub/SettingsPanel.tsx', 'utf8')
    expect(p).not.toMatch(/CERTIFICATE_TRIGGER|Auto-email/)
    expect(p).toContain('Certificates are emailed only when you confirm a delivery in Recipients.')
  })
  it('Issue & Bulk starts from the Default Certificate Type', () => {
    const p = readFileSync('components/certificates/hub/IssueBulkPanel.tsx', 'utf8')
    expect(p).toContain('const certType = picked ?? defaults.type')
    expect(p).toContain('type: v.defaultType')
  })
})
