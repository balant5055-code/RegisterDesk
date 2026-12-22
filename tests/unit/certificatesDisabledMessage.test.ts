// Enable Certificates switched OFF — one clear message wherever generation is refused, and no entry point that
// starts a job. Server behaviour (409 on jobs + issue, a running job stops after its page, no credit used, existing
// certificates still download and verify, normal generation once on again) is proven end to end in
// tests/emulator/certificateTemplateSafety.emu.test.ts; this file pins the wording and the UI wiring.

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve as resolvePath } from 'node:path'
import { CERTIFICATES_SWITCHED_OFF_MESSAGE, certificatesSwitchedOff } from '@/lib/certificates/types'

const ROOT = resolvePath(__dirname, '../..')
const read = (p: string) => readFileSync(resolvePath(ROOT, p), 'utf8').replace(/\r\n/g, '\n')

const MESSAGE = 'Certificates are currently disabled for this event. Please enable Certificates in Settings to generate new certificates.'
const ISSUE = read('components/certificates/hub/IssueBulkPanel.tsx')
const CHECKIN = read('app/(dashboard)/dashboard/check-in/operations/BulkActionBar.tsx')

describe('the message', () => {
  it('is the exact agreed wording', () => {
    expect(CERTIFICATES_SWITCHED_OFF_MESSAGE).toBe(MESSAGE)
  })

  it('applies only when an organizer switched certificates off (legacy enabled:false stays on)', () => {
    expect(certificatesSwitchedOff({ enabled: false, enabledSetByOrganizer: true })).toBe(true)
    expect(certificatesSwitchedOff({ enabled: false })).toBe(false)
    expect(certificatesSwitchedOff({ enabled: true, enabledSetByOrganizer: true })).toBe(false)
    expect(certificatesSwitchedOff(null)).toBe(false)
  })

  it('every server refusal uses the one constant: jobs, single issue, eligibility review, reissue, a stopped run', () => {
    for (const f of [
      'app/api/organizer/events/[eventId]/certificates/jobs/route.ts',
      'app/api/organizer/events/[eventId]/certificates/issue/route.ts',
      'app/api/organizer/events/[eventId]/certificates/eligibility/route.ts',
      'lib/certificates/reissue.ts',
      'lib/certificates/jobs.ts',
    ]) {
      const src = read(f)
      expect(src, f).toMatch(/certificatesSwitchedOff\(settings\)/)
      expect(src, f).toContain('CERTIFICATES_SWITCHED_OFF_MESSAGE')
    }
    for (const f of ['app/api/organizer/events/[eventId]/certificates/jobs/route.ts', 'app/api/organizer/events/[eventId]/certificates/issue/route.ts']) {
      expect(read(f), f).toMatch(/error: CERTIFICATES_SWITCHED_OFF_MESSAGE, code: 'CERTIFICATES_SWITCHED_OFF' \}, \{ status: 409 \}/)
    }
  })

  it('no screen carries its own, older wording', () => {
    for (const src of [ISSUE, CHECKIN]) {
      expect(src).not.toMatch(/switched off for this event|turned off for this event/i)
    }
  })
})

describe('Issue & Bulk', () => {
  it('shows the message above the Generate actions when switched off', () => {
    expect(ISSUE).toContain('{!defaults.enabled && <div className="mb-4" data-testid="certificates-disabled-note"><Note tone="warning">{CERTIFICATES_SWITCHED_OFF_MESSAGE}</Note></div>}')
    // above the buttons, not elsewhere on the page
    expect(ISSUE.indexOf('certificates-disabled-note')).toBeLessThan(ISSUE.indexOf("askToGenerate({ kind: 'all' })"))
  })

  it('every Generate entry is disabled while switched off, and none can open the confirmation', () => {
    expect(ISSUE).toMatch(/const blocked = gate\.blocked \|\| !defaults\.enabled/)
    expect(ISSUE).toMatch(/const locked = blocked \|\| !!blocker/)
    // All confirmed, Checked-in, Selected…, Single… and the picker's Generate
    // (and while a generation job is running: one at a time per event)
    expect(ISSUE.match(/disabled=\{busy \|\| locked \|\| !!activeJob( \|\| chosen\.size === 0)?\}/g)).toHaveLength(5)
    expect(ISSUE).toMatch(/function askToGenerate\(request: GenerationRequest\) \{\n(\s*\/\/.*\n)?\s*if \(!defaults\.enabled\) return/)
  })

  it('while on, the normal capacity / design guidance is unchanged', () => {
    expect(ISSUE).toContain('{defaults.enabled && blocker && (')
  })
})

describe('Check-in bulk bar', () => {
  it('reads Enable Certificates from the certificate settings it already may read', () => {
    expect(CHECKIN).toContain('/certificates/settings`')
    expect(CHECKIN).toMatch(/\(d\.settings \?\? d\.defaults\)\?\.enabled === false/)
  })

  it('disables the Certificates action and shows the message beside it — no confirmation, no toast', () => {
    expect(CHECKIN).toMatch(/<BAB icon=\{Award\} label="Certificates"[^\n]*disabled=\{certificatesDisabled\}/)
    expect(CHECKIN).toContain("const certificates = () => certificatesDisabled ? undefined : (setCertGate('checking'), setConfirm({")
    expect(CHECKIN).toMatch(/data-testid="checkin-certificates-disabled"[\s\S]{0,300}\{CERTIFICATES_SWITCHED_OFF_MESSAGE\}/)
  })

  it('a server refusal (switched off in another tab) turns the same inline state on', () => {
    expect(CHECKIN).toContain("if (res.status === 409 && (data as { code?: string }).code === 'CERTIFICATES_SWITCHED_OFF') { setCertsOff({ eventId, off: true }); return }")
  })

  it('an unreadable setting changes nothing (the server still decides)', () => {
    expect(CHECKIN).toMatch(/if \(!res\.ok\) return/)
    expect(CHECKIN).toMatch(/catch \{ \/\* unknown: the server decides \*\/ \}/)
  })
})
