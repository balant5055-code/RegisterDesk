// Design replacement in place + optional delivery: what the organizer is told, and the order the server keeps. The
// behaviour itself (same ID and storage key, no credit, nothing sent, failure recovery, concurrency, later delivery) is
// proven on Firestore in tests/emulator/certificateDesignInPlace.emu.test.ts.

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve as resolvePath } from 'node:path'
import { bulkReplacementFacts, DELIVER_LATER, DESIGN_UPDATED_NOTICE, replacementFacts } from '@/lib/certificates/lifecycleCopy'
import { isCompletePdf } from '@/lib/certificates/artifact'
import { serializeCertificate, type Certificate } from '@/lib/certificates/types'

const ROOT = resolvePath(__dirname, '../..')
const read = (p: string) => readFileSync(resolvePath(ROOT, p), 'utf8').replace(/\r\n/g, '\n')
const REISSUE = read('lib/certificates/reissue.ts')
const FIRESTORE = read('lib/certificates/firestore.ts')
const PANEL = read('components/certificates/hub/RecipientsPanel.tsx')
const DELIVER = read('components/certificates/hub/DeliverDialog.tsx')

describe('what the organizer is told', () => {
  it('the exact notice after a design update, and where delivery happens later', () => {
    expect(DESIGN_UPDATED_NOTICE).toBe('Your certificates have been updated. No email or WhatsApp messages will be sent.')
    expect(DELIVER_LATER).toBe('You can deliver them later from Deliver & Track.')
    expect(PANEL.match(/\$\{DESIGN_UPDATED_NOTICE\} \$\{DELIVER_LATER\}/g)).toHaveLength(2)      // single and bulk
    expect(PANEL).not.toContain('replaced by new ones')
  })
  it('one certificate: same ID, link, QR code and issue date; no extra copy; no credit; nobody notified; corrections elsewhere', () => {
    const t = replacementFacts('design', false).join(' ')
    expect(t).toMatch(/No certificate credit is used/)
    expect(t).toMatch(/ID, verification link, QR code, download link and issue date stay the same/)
    expect(t).toMatch(/no extra copy is stored/)
    expect(t).toMatch(/Nobody is notified: no email and no WhatsApp message is sent/)
    expect(t).toMatch(/Reissue with corrected details/)
    expect(t).not.toMatch(/A new certificate is made|marked “Replaced”/)
  })
  it('a correction still makes a new certificate and ends the old one', () => {
    expect(replacementFacts('correction', true).join(' ')).toMatch(/A new certificate is made.*marked “Replaced”.*photo/)
  })
  it('many certificates: updated, each keeping its identity, no copies, nothing sent', () => {
    const t = bulkReplacementFacts(10).join(' ')
    expect(t).toMatch(/These 10 certificates are updated in the current active design/)
    expect(t).toMatch(/keeps its ID, verification link, QR code, download link and issue date/)
    expect(t).toMatch(/no extra copies are stored/)
    expect(t).toMatch(/Nobody is notified/)
  })
})

describe('delivery is optional', () => {
  it('with no channel ticked, the dialog finishes without sending and without asking the server', () => {
    expect(DELIVER).toContain('const noChannel = !!channels && !DELIVERY_CHANNELS.some(c => channelUsable(channels[c]) && options.channels[c])')
    expect(DELIVER).toMatch(/noChannel && !busy \? \(\s*<button[^>]*data-testid="deliver-finish-without-sending" onClick=\{close\}>Finish without sending<\/button>/)
    expect(DELIVER).toContain('No email or WhatsApp messages will be sent. {DELIVER_LATER}')
    // Sending still needs its confirmation and the counted numbers; nothing starts by itself.
    expect(DELIVER.match(/api\.startDelivery\(/g)).toHaveLength(1)
    expect(DELIVER).toContain('confirm: { email: plan.email.toSend, whatsapp: plan.whatsapp.toSend }, requestKey')
  })
  it('replacing never opens a delivery', () => {
    const replace = PANEL.slice(PANEL.indexOf('{redesigning && ('), PANEL.indexOf('{history && <HistoryDialog'))
    expect(replace).not.toMatch(/setDelivering|DeliverDialog|startDelivery/)
  })
})

describe('the server keeps the safe order', () => {
  const body = REISSUE.slice(REISSUE.indexOf('async function updateDesignInPlace'))
  const at = (s: string) => { const i = body.indexOf(s); expect(i, s).toBeGreaterThan(-1); return i }
  it('claim → render → check → keep the current file → overwrite the same key → check it is there → save', () => {
    const order = ['claimDesignUpdate(', 'renderCertificatePdf(', 'isCompletePdf(pdf)', 'readCertificateArtifact(key)',
      'uploadCertificateArtifact(old.eventSlug, old.certificateId, pdf)', 'certificateArtifactExists(fileKey)', 'commitDesignUpdate(']
    const idx = order.map(at)
    expect(idx).toEqual([...idx].sort((a, b) => a - b))
  })
  it('the same ID, verification link and saved issue date; no new certificate id, no credit', () => {
    expect(body).toContain('verifyUrl: `${getEmailAppUrl()}/verify/certificate/${old.certificateId}`')
    expect(body).toContain('contextFromSnapshot(old.data, old.certificateId)')
    expect(body).toContain('if (!context.issueDate) context.issueDate = issuedOn(old)')
    expect(body).not.toMatch(/generateCertificateId|reserveServiceUnits|issueReplacement/)
  })
  it('a failure puts the original file back, or removes a file nothing points at; a lost answer is recognised', () => {
    expect(body).toContain('if (now && now.designUpdateId === owner) return { certificate: now, created: true }')
    expect(body).toContain('else await uploadCertificateArtifact(old.eventSlug, old.certificateId, original)')
    expect(body).toContain('if (now === null || !original) await deleteCertificateArtifact(key)')
    expect(body).toContain('await releaseDesignUpdate(old.certificateId, owner)')
  })
  it('a correction still makes a new linked certificate', () => {
    expect(REISSUE).toContain("if (kind === 'design') return updateDesignInPlace(old, p, actorUid, args.reason)")
    expect(REISSUE).toContain('const { fileKey, fileSize } = await uploadCertificateArtifact(old.eventSlug, newId, pdf)')
  })
  it('one writer per certificate; the save checks it still holds it and that the certificate is still valid; no credit', () => {
    const claim = FIRESTORE.slice(FIRESTORE.indexOf('export async function claimDesignUpdate'), FIRESTORE.indexOf('export async function commitDesignUpdate'))
    const commit = FIRESTORE.slice(FIRESTORE.indexOf('export async function commitDesignUpdate'), FIRESTORE.indexOf('export async function releaseDesignUpdate'))
    expect(claim).toContain('is being updated right now')
    expect(claim).toContain('if (c.templateVersionId === args.targetVersionId) return { done: true as const, certificate: c }')
    expect(commit).toContain("if (c.designUpdateLock?.owner !== args.owner)")
    expect(commit).toContain('if (!certificateStands(c))')
    expect(commit).toContain("stageHistory(tx, c, 'design_replaced'")
    for (const s of [claim, commit]) expect(s).not.toMatch(/txnReadUsage|txnTrimUnits|reserveServiceUnits|certificates\.consumed/)
  })
  it('making the same file again waits for an update in progress', () => {
    expect(read('lib/certificates/generate.ts')).toContain("if (existing.designUpdateLock && existing.designUpdateLock.untilMs > Date.now()) return { ok: false, error: 'busy' }")
  })
})

describe('details', () => {
  it('only a whole PDF replaces a file', () => {
    const pdf = new Uint8Array(Buffer.from(`%PDF-1.7\n${'x'.repeat(400)}\n%%EOF\n`, 'latin1'))
    expect(isCompletePdf(pdf)).toBe(true)
    expect(isCompletePdf(pdf.subarray(0, 300))).toBe(false)                                 // cut short
    expect(isCompletePdf(new Uint8Array(Buffer.from(`<html>${'x'.repeat(400)}%%EOF`, 'latin1')))).toBe(false)
    expect(isCompletePdf(new Uint8Array(0))).toBe(false)
  })
  it('the update lock never reaches a browser', () => {
    const c = { certificateId: 'RDC-2026-AAAAAA', verificationToken: 'x', designUpdateLock: { owner: 'o', untilMs: 1 }, designUpdateId: 'o', generatedAt: null, emailedAt: null, revokedAt: null, lastDownloadedAt: null } as unknown as Certificate
    const s = serializeCertificate(c) as unknown as Record<string, unknown>
    expect(s).not.toHaveProperty('designUpdateLock')
    expect(s).not.toHaveProperty('designUpdateId')
    expect(s).not.toHaveProperty('verificationToken')
  })
  it('the history says an in-place update kept the certificate', () => {
    expect(read('components/certificates/hub/LifecycleDialogs.tsx')).toContain("e.action === 'design_replaced' && !e.previousCertificateId")

  })
})
