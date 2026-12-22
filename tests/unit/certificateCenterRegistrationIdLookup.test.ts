// Certificate Center page: a registration ID search must not look as if it needs a ticket code.
// The server side (lookup by registration ID alone, download without a code, photo only with one) is proven against the
// emulator in tests/emulator/certificateCenterRegistrationIdLookup.emu.test.ts; this pins what the attendee is shown.

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'

const read = (p: string) => readFileSync(p, 'utf8').replace(/\r\n/g, '\n')
const center = read('app/events/[slug]/certificates/CertificateCenterClient.tsx')
const check  = read('components/certificates/PhotoTicketCheck.tsx')

describe('lookup by registration ID is a mode of its own', () => {
  it('offers Registration ID and Ticket Code as separate choices', () => {
    expect(center).toMatch(/\{ id: 'registrationId', label: 'Registration ID'/)
    expect(center).toMatch(/\{ id: 'ticketCode',\s+label: 'Ticket Code'/)
  })
  it('sends exactly the one field that was chosen', () => {
    expect(center).toContain('body:    JSON.stringify({ [mode]: q }),')
  })
  it('passes a ticket code on to the photo only when the search WAS a ticket code', () => {
    expect(center).toContain("searchedCode.current = mode === 'ticketCode' ? q : ''")
  })
})

describe('the download never waits for a ticket code', () => {
  const button = center.slice(center.indexOf('onClick={() => { void downloadPdf(') - 400, center.indexOf('onClick={() => { void downloadPdf('))
  it('is disabled only while busy or while the photo answer is still coming', () => {
    expect(button).toContain("disabled={!!action[r.certificateId] || !p || p.readiness === 'resolving'}")
    expect(button).not.toMatch(/verified/)
  })
  it('falls back to the lookup credential when no photo proof was given', () => {
    expect(center).toContain('const downloadToken = p?.photoCapability || r.downloadCapability')
  })
})

describe('the ticket code is asked for only when the attendee chooses the photo', () => {
  it('starts closed', () => {
    expect(check).toContain('const [open,  setOpen]  = useState(false)')
  })
  it('shows "Add my photo" and no code field until it is chosen', () => {
    const closed = check.slice(check.indexOf('{codeAllowed && !open ? ('), check.indexOf(') : codeAllowed ? ('))
    expect(closed).toContain('Add my photo')
    expect(closed).toContain('onClick={() => setOpen(true)}')
    expect(closed).not.toMatch(/<input|<form|Ticket code<\/label>/)
    expect(closed).toContain('Your certificate downloads without it.')
  })
  it('the code form exists only on the opened branch', () => {
    const opened = check.slice(check.indexOf(') : codeAllowed ? ('))
    expect(opened).toContain('<form onSubmit={submit}')
    expect(check.indexOf('<form onSubmit={submit}')).toBeGreaterThan(check.indexOf(') : codeAllowed ? ('))
  })
  it('the section is labelled optional', () => {
    expect(check).toContain('(optional)')
  })
})
