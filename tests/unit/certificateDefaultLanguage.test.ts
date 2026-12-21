// Certificate content language: English by default, everywhere a certificate is made.
//
// There is no language setting on a template, a version, a certificate or the event's certificate settings. The words
// on a certificate are the template's own text plus the participant's and event's details; each run of letters is drawn
// in the script it is written in (scriptText.ts / certificateText.ts). So "the default language" is the text and date
// format a new template, a preview and every generation path start from: this file pins that they are English and
// that nothing can reset a saved design's or an issued certificate's words. Issuing Tamil, Hindi and other names, and
// issued certificates keeping their own design after edits, are proven end to end in
// tests/emulator/certificateTemplateSafety.emu.test.ts.

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve as resolvePath } from 'node:path'
import { defaultTemplateInput } from '@/lib/certificates/types'
import { PLACEHOLDERS } from '@/lib/certificates/placeholders'
import { PREVIEW_NAMES } from '@/lib/certificates/guidedWorkflow'
import { formatToday } from '@/lib/certificates/generate'
import { createElement, type PaletteKind } from '@/components/certificates/builder/lib'

const ROOT = resolvePath(__dirname, '../..')
const read = (p: string) => readFileSync(resolvePath(ROOT, p), 'utf8').replace(/\r\n/g, '\n')

/** English letters, digits and punctuation only: no Indian script, Urdu or other alphabet. */
const ENGLISH = /^[\p{Script=Latin}\p{Script=Common}]*$/u
const ENGLISH_DATE = /^\d{1,2} (January|February|March|April|May|June|July|August|September|October|November|December) \d{4}$/

/** Every file that writes a date onto a certificate PDF: generation, bulk jobs, single issue, reissue, downloads. */
const DATE_WRITERS = [
  'lib/certificates/generate.ts',
  'lib/certificates/jobs.ts',
  'app/api/organizer/events/[eventId]/certificates/issue/route.ts',
  'app/api/certificates/download/[registrationId]/route.ts',
  'app/api/certificates/[certificateId]/route.ts',
]

/** Every path that draws a Certificate Centre PDF, the builder's preview included. */
const RENDERERS = [
  'app/api/organizer/events/[eventId]/certificates/templates/[templateId]/preview/route.ts',
  'lib/certificates/generate.ts',
  'lib/certificates/reissue.ts',
]
/** The two routes that redraw a certificate from before the Certificate Centre. They never create one. */
const LEGACY_REDRAW = [
  'app/api/certificates/download/[registrationId]/route.ts',
  'app/api/certificates/[certificateId]/route.ts',
]

describe('a new template is English', () => {
  it('starts from English wording', () => {
    const t = defaultTemplateInput()
    expect(t.title).toBe('Certificate of Participation')
    expect(t.subtitle).toBe('This is to certify that')
    for (const v of Object.values(t)) if (typeof v === 'string') expect(v).toMatch(ENGLISH)
  })

  it('every element added in the builder starts with English text and a standard font', () => {
    const kinds: PaletteKind[] = ['text', 'participantName', 'eventName', 'eventDate', 'certificateId', 'issueDate']
    for (const k of kinds) {
      const el = createElement(k, 1)
      expect(el.type).toBe('text')
      if (el.type !== 'text') continue
      expect(el.content).toMatch(ENGLISH)
      expect(el.fontFamily).toBe('helvetica')
    }
  })

  it('a design without a title falls back to the English one', () => {
    expect(read('lib/certificates/pdf.ts')).toContain("template.title || 'Certificate of Participation'")
  })
})

describe('every workflow starts in English', () => {
  it('the preview starts with an English sample name; other scripts are offered, never preselected', () => {
    expect(PREVIEW_NAMES[0].name).toMatch(ENGLISH)
    expect(read('components/certificates/hub/GuidedSteps.tsx')).toContain('useState<string>(PREVIEW_NAMES[0].name)')
    const labels = PREVIEW_NAMES.map(n => n.label)
    for (const l of ['Tamil', 'Hindi', 'Telugu', 'Kannada', 'Malayalam']) expect(labels).toContain(l)
  })

  it('the sample details a preview fills in are English', () => {
    for (const p of PLACEHOLDERS) expect(p.example).toMatch(ENGLISH)
  })

  it('dates are written in English, whatever the server or browser language is', () => {
    expect(formatToday()).toMatch(ENGLISH_DATE)
    for (const f of DATE_WRITERS) {
      const src = read(f)
      const calls = src.match(/toLocaleDateString\([^)]*\)?/g) ?? []
      expect(calls.length, f).toBeGreaterThan(0)
      for (const c of calls) expect(c, f).toMatch(/toLocaleDateString\('en-IN'/)
    }
  })

  it('reissue stamps the new issue date the same English way', () => {
    expect(read('lib/certificates/reissue.ts')).toContain('issueDate: formatToday()')
  })
})

describe('nothing can reset a saved or issued language', () => {
  it('no template, version, certificate or settings record carries a language to default or overwrite', () => {
    const types = read('lib/certificates/types.ts')
    expect(types).not.toMatch(/^\s*(language|lang|locale)\??\s*:/m)
    for (const f of ['lib/certificates/templateVersions.ts', 'lib/certificates/validation.ts']) {
      expect(read(f)).not.toMatch(/\b(language|locale)\b/)
    }
  })
})

describe('preview and generated PDF draw the same words the same way', () => {
  it('every path, preview included, uses the one renderer', () => {
    for (const f of RENDERERS) expect(read(f), f).toMatch(/renderCertificatePdf/)
  })

  it('both renderers, and the legacy redraw, draw every script with the same text engine', () => {
    for (const f of ['lib/certificates/render.ts', 'lib/certificates/pdf.ts']) expect(read(f), f).toContain('buildCertificateFonts(doc, await buildFontSet(doc))')
    for (const f of LEGACY_REDRAW) expect(read(f), f).toMatch(/generateCertificatePdf\(template, record, verifyUrl, issueDate\)/)
  })

  it('the preview prints the event’s own details, as generation does, and the chosen sample name', () => {
    const src = read('app/api/organizer/events/[eventId]/certificates/templates/[templateId]/preview/route.ts')
    expect(src).toContain('const { eventName, eventDate, eventLocation, organizerName } = loaded.ctx')
    expect(src).toContain('context.participantName = opts.name.trim()')
  })
})
