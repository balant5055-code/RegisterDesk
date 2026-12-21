// Financial remediation · Phase 5 (P2-5) — certificate units are never stranded, never double-consumed and
// never freed for a certificate that was issued — on REAL Firestore (claims, units, records, releases,
// reviews). Rendering, the R2 upload, delivery and side effects are stubbed; failures are injected at each
// step, including a timed-out commit (the record commits, the call reports an error) and a crash (the
// failure path itself dies, leaving everything to the stale-claim sweep).
// Isolation: every event / draft / registration id is pid-suffixed and the sweep is scoped to this suite's
// events (scopeEventId). No request leaves the process.

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 120_000
const P = process.pid
const UID = `p5c-org-${P}`

const h = vi.hoisted(() => ({
  renderThrows: 0, uploadThrows: 0, issue: 'normal' as 'normal' | 'throw_before' | 'commit_then_throw',
  settleCrash: 0, deliveryThrows: false, uploads: [] as string[], deletes: [] as string[], delivered: [] as string[],
}))
vi.mock('@/lib/certificates/render', async orig => ({
  ...(await orig<typeof import('@/lib/certificates/render')>()),
  renderCertificatePdf: async () => {
    if (h.renderThrows > 0) { h.renderThrows--; throw new Error('render failed') }
    return new Uint8Array([37, 80, 68, 70])
  },
}))
vi.mock('@/lib/certificates/artifact', async orig => ({
  ...(await orig<typeof import('@/lib/certificates/artifact')>()),
  uploadCertificateArtifact: async (slug: string, id: string) => {
    if (h.uploadThrows > 0) { h.uploadThrows--; throw new Error('R2 unavailable') }
    const key = `events/${slug}/certificates/${id}.pdf`
    h.uploads.push(key)
    return { fileKey: key, fileSize: 4 }
  },
  deleteCertificateArtifact: async (key: string) => { h.deletes.push(key) },
}))
vi.mock('@/lib/certificates/whatsapp', () => ({
  sendCertificateWhatsApp: async (a: { certificateId: string }) => {
    if (h.deliveryThrows) throw new Error('WhatsApp delivery failed')
    h.delivered.push(a.certificateId)
  },
}))
// Delivery runs after the response in production and can never fail generation.
vi.mock('@/lib/server/afterResponse', () => ({ runAfterResponse: async (_l: string, fn: () => Promise<void>) => { try { await fn() } catch { /* delivery failure */ } } }))
vi.mock('@/lib/integrations/webhooks', () => ({ enqueueWebhook: async () => {} }))
vi.mock('@/lib/crm/service', () => ({ crmRecordCertificate: () => {} }))
vi.mock('@/lib/monitoring/sentry', () => ({ captureError: () => {}, captureFinancialError: () => {}, captureWebhookError: () => {}, flushMonitoring: async () => {} }))
vi.mock('@/lib/certificates/firestore', async orig => {
  const real = await orig<typeof import('@/lib/certificates/firestore')>()
  return {
    ...real,
    issueCertificateUnderClaim: async (...a: Parameters<typeof real.issueCertificateUnderClaim>) => {
      if (h.issue === 'throw_before') { h.issue = 'normal'; throw new Error('firestore unavailable') }
      if (h.issue === 'commit_then_throw') { h.issue = 'normal'; await real.issueCertificateUnderClaim(...a); throw new Error('DEADLINE_EXCEEDED') }
      return real.issueCertificateUnderClaim(...a)
    },
    settleFailedIssuance: async (...a: Parameters<typeof real.settleFailedIssuance>) => {
      if (h.settleCrash > 0) { h.settleCrash--; throw new Error('process died') }
      return real.settleFailedIssuance(...a)
    },
  }
})

const DESIGNED = { version: 1, canvas: { width: 800, height: 600 }, elements: [{ id: 't1', type: 'text', content: '{{participantName}}', zIndex: 1, x: 0.1, y: 0.4, fontFamily: 'helvetica', fontSizeFrac: 0.05, weight: 'normal', color: '#111', align: 'center' }] }

describeEmu('Phase 5 · every certificate unit ends used, released (proven) or under review — exactly once', () => {
  let adminDb: import('firebase-admin/firestore').Firestore
  let FS: typeof import('firebase-admin/firestore')
  let G: typeof import('@/lib/certificates/generate')
  let C: typeof import('@/lib/certificates/firestore')
  const drafts = new Set<string>(), slugs = new Set<string>(), regs = new Set<string>()
  let n = 0

  /** An event with its OWN certificate allowance of `units`. */
  async function event(units: number) {
    const k = ++n
    const d = `p5c-d${k}-${P}`, slug = `p5c-ev${k}-${P}`
    drafts.add(d); slugs.add(slug)
    await adminDb.doc(`events/${slug}`).set({ slug, uid: UID, draftId: d, lifecycleStatus: 'completed' })
    await adminDb.doc(`eventServiceAllowances/${d}`).set({ draftId: d, organizerUid: UID, certificates: { purchased: units, consumed: 0, onExhausted: 'block' } })
    return { d, slug }
  }
  async function participant(e: { d: string }) {
    const r = `p5c-reg${++n}-${P}`
    regs.add(r)
    await adminDb.doc(`registrations/${r}`).set({ eventId: e.d, status: 'confirmed', paymentStatus: 'paid', organizerUid: UID })
    return r
  }
  const issue = (e: { d: string; slug: string }, registrationId: string) => G.generateCertificate({
    input: {
      eventId: e.d, eventSlug: e.slug, organizerUid: UID, eventName: 'P5C', eventDate: '1 Nov 2026', eventLocation: 'Chennai', organizerName: 'Org',
      registrationId, attendeeName: 'Runner', attendeeEmail: `${registrationId}@example.com`, ticketCode: 'T1', passName: 'Pass',
      bibNumber: '', distance: '', finishTime: '', position: '', category: '',
    } as never,
    certificateType: 'participation' as never, source: 'manual' as never, sendWhatsApp: true,
    template: { templateId: 'tpl-p5c', templateType: 'image', dimensions: { width: 800, height: 600 }, layout: DESIGNED } as never,
    prefetched: { templateBytes: new Uint8Array([1]), assets: {} } as never,
  })
  const ledger = async (d: string) => (await adminDb.doc(`eventServiceAllowances/${d}`).get()).data()!.certificates as { purchased: number; consumed: number }
  const usageIds = async (d: string) => (await adminDb.collection(`eventServiceAllowances/${d}/usage`).get()).docs.map(x => x.id).sort()
  const certs = async (e: { d: string }) => (await adminDb.collection('certificates').where('eventId', '==', e.d).get()).docs
  const claimRef = async (e: { d: string }, r: string) => adminDb.collection('certificateClaims').doc((await import('@/lib/certificates/id')).certificateClaimId(e.d, r, 'participation'))
  const ageClaim = async (e: { d: string }, r: string) => (await claimRef(e, r)).update({ createdAt: FS.Timestamp.fromMillis(Date.now() - 60 * 60_000) })
  const sweep = (e: { d: string }) => C.sweepStaleCertificateClaims({ scopeEventId: e.d })
  const releases = async (certificateId: string) => (await adminDb.doc(`${C.CERTIFICATE_UNIT_RELEASES}/${certificateId}`).get()).data()
  const review = async (certificateId: string) => (await adminDb.doc(`${C.CERTIFICATE_UNIT_REVIEWS}/${certificateId}`).get()).data()

  async function wipe() {
    for (const d of drafts) {
      await adminDb.recursiveDelete(adminDb.doc(`eventServiceAllowances/${d}`)).catch(() => null)
      for (const col of ['certificates', 'certificateClaims', C.CERTIFICATE_UNIT_RELEASES, C.CERTIFICATE_UNIT_REVIEWS]) {
        for (const x of (await adminDb.collection(col).where('eventId', '==', d).get()).docs) await x.ref.delete()
      }
    }
    for (const s of slugs) await adminDb.doc(`events/${s}`).delete().catch(() => null)
    for (const r of regs) await adminDb.doc(`registrations/${r}`).delete().catch(() => null)
    drafts.clear(); slugs.clear(); regs.clear()
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb } = await import('@/lib/firebase/admin'))
    FS = await import('firebase-admin/firestore')
    G = await import('@/lib/certificates/generate')
    C = await import('@/lib/certificates/firestore')
  }, T)
  beforeEach(async () => {
    Object.assign(h, { renderThrows: 0, uploadThrows: 0, issue: 'normal', settleCrash: 0, deliveryThrows: false })
    h.uploads.length = 0; h.deletes.length = 0; h.delivered.length = 0
    await wipe()
  }, T)
  afterAll(wipe, T)

  // ═══ the normal path ═════════════════════════════════════════════════════════════════════════════
  it('SUCCESS · one certificate, one unit used (usage keyed by the certificate), claim marked issued, nothing sent', async () => {
    const e = await event(5), r = await participant(e)
    const out = await issue(e, r)
    expect(out.created).toBe(true)
    const id = out.certificate.certificateId
    expect(await ledger(e.d)).toMatchObject({ consumed: 1 })
    expect(await usageIds(e.d)).toEqual([`cert_${id}`])
    expect((await (await claimRef(e, r)).get()).data()).toMatchObject({ certificateId: id, state: 'issued', allowanceDraftId: e.d })
    expect(h.delivered).toEqual([])   // CERT-P4 — generating never sends; a confirmed delivery does
  }, T)

  it('ALREADY ISSUED + DUPLICATE RETRY + DELAYED RETRY · returns the same certificate; never a second unit', async () => {
    const e = await event(5), r = await participant(e)
    const first = await issue(e, r)
    for (let i = 0; i < 3; i++) expect(await issue(e, r)).toMatchObject({ created: false, certificate: { certificateId: first.certificate.certificateId } })
    await ageClaim(e, r)
    expect(await sweep(e)).toMatchObject({ deleted: 1, unitsReleased: 0, reviewed: 0 })   // vestigial claim removed, unit KEPT
    expect(await issue(e, r)).toMatchObject({ created: false })
    expect(await ledger(e.d)).toMatchObject({ consumed: 1 })
  }, T)

  it('CONCURRENT RETRIES · five at once issue ONE certificate and take ONE unit', async () => {
    const e = await event(5), r = await participant(e)
    const out = await Promise.allSettled([1, 2, 3, 4, 5].map(() => issue(e, r)))
    const created = out.filter(o => o.status === 'fulfilled' && o.value.created)
    expect(created).toHaveLength(1)
    for (const o of out) if (o.status === 'rejected') expect(String(o.reason?.name ?? o.reason)).toMatch(/InProgress/)
    expect(await certs(e)).toHaveLength(1)
    expect(await ledger(e.d)).toMatchObject({ consumed: 1 })
  }, T)

  // ═══ failures at each step ═══════════════════════════════════════════════════════════════════════
  it('FAILED BEFORE CREATION (render) · the unit is released once, with a release record; the retry takes exactly one unit', async () => {
    const e = await event(5), r = await participant(e)
    h.renderThrows = 1
    await expect(issue(e, r)).rejects.toThrow('render failed')
    expect(await ledger(e.d)).toMatchObject({ consumed: 0 })
    expect(await usageIds(e.d)).toEqual([])
    const rel = (await adminDb.collection(C.CERTIFICATE_UNIT_RELEASES).where('eventId', '==', e.d).get()).docs
    expect(rel).toHaveLength(1)
    expect(rel[0].data()).toMatchObject({ releasedBy: 'generation_failure', quantity: 1, draftId: e.d })
    expect((await (await claimRef(e, r)).get()).exists).toBe(false)
    const ok = await issue(e, r)
    expect(ok.created).toBe(true)
    expect(await ledger(e.d)).toMatchObject({ consumed: 1 })
  }, T)

  it('STORAGE FAILURE (upload) · no record, unit released, nothing to delete; retry succeeds', async () => {
    const e = await event(5), r = await participant(e)
    h.uploadThrows = 1
    await expect(issue(e, r)).rejects.toThrow('R2 unavailable')
    expect(await ledger(e.d)).toMatchObject({ consumed: 0 })
    expect(h.deletes).toEqual([])
    expect((await issue(e, r)).created).toBe(true)
    expect(await ledger(e.d)).toMatchObject({ consumed: 1 })
  }, T)

  it('RECORD WRITE FAILED after upload · proven unissued: unit released, the orphan object deleted AFTER the decision', async () => {
    const e = await event(5), r = await participant(e)
    h.issue = 'throw_before'
    await expect(issue(e, r)).rejects.toThrow('firestore unavailable')
    expect(await certs(e)).toHaveLength(0)
    expect(await ledger(e.d)).toMatchObject({ consumed: 0 })
    expect(h.deletes).toEqual(h.uploads)
  }, T)

  it('TIMED-OUT COMMIT · the record committed although the call failed: it IS issued — unit kept, object kept, certificate returned', async () => {
    const e = await event(5), r = await participant(e)
    h.issue = 'commit_then_throw'
    const out = await issue(e, r)
    expect(out.created).toBe(true)
    expect(await certs(e)).toHaveLength(1)
    expect(await ledger(e.d)).toMatchObject({ consumed: 1 })
    expect(h.deletes).toEqual([])
    expect(await releases(out.certificate.certificateId)).toBeUndefined()
  }, T)

  it('DELIVERY FAILURE after generation · the certificate stands and its unit stays used', async () => {
    const e = await event(5), r = await participant(e)
    h.deliveryThrows = true
    const out = await issue(e, r)
    expect(out.created).toBe(true)
    expect(await ledger(e.d)).toMatchObject({ consumed: 1 })
    expect(await usageIds(e.d)).toEqual([`cert_${out.certificate.certificateId}`])
  }, T)

  // ═══ interruption and recovery ═══════════════════════════════════════════════════════════════════
  it('INTERRUPTED (crash) → RETRY · held while in flight; the sweep proves it unissued and releases the unit; the retry takes ONE — total one', async () => {
    const e = await event(5), r = await participant(e)
    h.renderThrows = 1; h.settleCrash = 1                                          // render fails, then the failure path dies
    await expect(issue(e, r)).rejects.toThrow('render failed')
    const stale = (await (await claimRef(e, r)).get()).data()!
    expect(await ledger(e.d)).toMatchObject({ consumed: 1 })                       // the unit is still taken…
    await expect(issue(e, r)).rejects.toThrow()                                     // …and the tuple is held, not re-billed
    expect(await ledger(e.d)).toMatchObject({ consumed: 1 })
    expect(await sweep(e)).toMatchObject({ deleted: 0, unitsReleased: 0 })         // too young to sweep
    await ageClaim(e, r)
    expect(await sweep(e)).toMatchObject({ deleted: 1, unitsReleased: 1, reviewed: 0 })
    expect(await releases(stale.certificateId)).toMatchObject({ releasedBy: 'stale_claim_sweep', proof: 'claim_deleted_with_release_no_certificate_for_claim' })
    expect(await ledger(e.d)).toMatchObject({ consumed: 0 })
    const ok = await issue(e, r)
    expect(ok.created).toBe(true)
    expect(ok.certificate.certificateId).not.toBe(stale.certificateId)
    expect(await ledger(e.d)).toMatchObject({ consumed: 1 })
    expect(await usageIds(e.d)).toEqual([`cert_${ok.certificate.certificateId}`])
  }, T)

  it('STALE PROCESS AFTER A NEWER SUCCESS · the delayed write is refused (claim lost); nothing overwritten, released or consumed again', async () => {
    const e = await event(5), r = await participant(e)
    h.renderThrows = 1; h.settleCrash = 1
    await expect(issue(e, r)).rejects.toThrow()
    const old = (await (await claimRef(e, r)).get()).data()!.certificateId as string
    await ageClaim(e, r); await sweep(e)
    const fresh = await issue(e, r)
    // The old process wakes up and tries to write its certificate.
    const input = { certificateId: old, eventId: e.d, eventSlug: [...slugs].pop(), registrationId: r, organizerUid: UID, certificateType: 'participation' } as never
    await expect(C.issueCertificateUnderClaim(input, 'participation' as never)).rejects.toThrow('CERTIFICATE_CLAIM_LOST')
    expect(await C.settleFailedIssuance({ eventId: e.d, registrationId: r, certificateType: 'participation' as never, certificateId: old })).toBe('not_owned')
    expect((await certs(e)).map(d => d.id)).toEqual([fresh.certificate.certificateId])
    expect(await ledger(e.d)).toMatchObject({ consumed: 1 })
  }, T)

  // ═══ contradictory states (seeded) — never guessed ═══════════════════════════════════════════════
  async function seedClaim(e: { d: string; slug: string }, r: string, o: { state?: string; usage?: boolean; record?: boolean; otherRecord?: boolean }) {
    const id = `RDC-P5C-${P}-${++n}`
    await (await claimRef(e, r)).set({ eventId: e.d, registrationId: r, certificateType: 'participation', certificateId: id, state: o.state ?? 'issuing', allowanceDraftId: e.d, createdAt: FS.Timestamp.fromMillis(Date.now() - 60 * 60_000) })
    if (o.usage) {
      await adminDb.doc(`eventServiceAllowances/${e.d}/usage/cert_${id}`).set({ service: 'certificates', quantity: 1 })
      await adminDb.doc(`eventServiceAllowances/${e.d}`).set({ certificates: { consumed: FS.FieldValue.increment(1) } }, { merge: true })
    }
    if (o.record) await adminDb.doc(`certificates/${id}`).set({ certificateId: id, eventId: e.d, registrationId: r, certificateType: 'participation' })
    if (o.otherRecord) await adminDb.doc(`certificates/${id}-OTHER`).set({ certificateId: `${id}-OTHER`, eventId: e.d, registrationId: r, certificateType: 'participation' })
    return id
  }

  it('USAGE MISSING BUT CERTIFICATE EXISTS · review (no unit taken automatically); claim kept out of the sweep loop', async () => {
    const e = await event(5), r = await participant(e)
    const id = await seedClaim(e, r, { record: true })
    expect(await sweep(e)).toMatchObject({ reviewed: 1, unitsReleased: 0, deleted: 0 })
    expect(await review(id)).toMatchObject({ reason: 'certificate_without_unit', state: 'open', recordSameTuple: true, usageExists: false })
    expect(await ledger(e.d)).toMatchObject({ consumed: 0 })
    expect(await sweep(e)).toMatchObject({ reviewed: 0, deleted: 0, skipped: 1 })  // pending review: untouched
  }, T)

  it('CERTIFICATE MISSING BUT USAGE EXISTS · released only with the claim-gate proof; a claim already marked ISSUED is a review instead', async () => {
    const e = await event(5)
    const r1 = await participant(e), r2 = await participant(e)
    const a = await seedClaim(e, r1, { usage: true })                              // issuing, no record ⇒ provably unissued
    const b = await seedClaim(e, r2, { usage: true, state: 'issued' })             // says issued, record gone ⇒ contradiction
    expect(await sweep(e)).toMatchObject({ unitsReleased: 1, reviewed: 1 })
    expect(await releases(a)).toMatchObject({ quantity: 1 })
    expect(await review(b)).toMatchObject({ reason: 'claim_issued_but_certificate_missing', usageExists: true })
    expect(await usageIds(e.d)).toEqual([`cert_${b}`])
    expect(await ledger(e.d)).toMatchObject({ consumed: 1 })
  }, T)

  it('CONTRADICTORY · a unit for this id while the tuple has a certificate under ANOTHER id is a review, never a release', async () => {
    const e = await event(5), r = await participant(e)
    const id = await seedClaim(e, r, { usage: true, otherRecord: true })
    expect(await sweep(e)).toMatchObject({ reviewed: 1, unitsReleased: 0 })
    expect(await review(id)).toMatchObject({ reason: 'unit_with_certificate_under_other_id', tupleHasOtherCertificate: true })
    expect(await usageIds(e.d)).toEqual([`cert_${id}`])
  }, T)

  it('RELEASE IDEMPOTENCY · repeated and concurrent settlement / sweeps release a unit exactly once', async () => {
    const e = await event(5), r = await participant(e)
    const id = await seedClaim(e, r, { usage: true })
    const settle = () => C.settleFailedIssuance({ eventId: e.d, registrationId: r, certificateType: 'participation' as never, certificateId: id })
    const out = await Promise.all([settle(), settle(), sweep(e), sweep(e), settle()])
    expect(out.filter(o => o === 'released').length + out.filter(o => typeof o === 'object' && (o as { unitsReleased: number }).unitsReleased === 1).length).toBe(1)
    expect(await ledger(e.d)).toMatchObject({ consumed: 0 })
    expect(await settle()).toBe('not_owned')
    expect(await sweep(e)).toMatchObject({ unitsReleased: 0 })
  }, T)

  // ═══ event-specific allowances, several participants ═════════════════════════════════════════════
  it('MULTIPLE PARTICIPANTS + EVENT-SPECIFIC ALLOWANCES · each event’s own units only; exhaustion on one never borrows another’s', async () => {
    const a = await event(2), b = await event(3)
    const ra = [await participant(a), await participant(a), await participant(a)]
    const rb = [await participant(b), await participant(b)]
    h.renderThrows = 1
    const outA = await Promise.allSettled(ra.map(r => issue(a, r)))
    const outB = await Promise.allSettled(rb.map(r => issue(b, r)))
    expect(outB.every(o => o.status === 'fulfilled')).toBe(true)
    expect(await ledger(b.d)).toMatchObject({ consumed: 2, purchased: 3 })
    const issuedA = outA.filter(o => o.status === 'fulfilled').length
    expect(await ledger(a.d)).toMatchObject({ consumed: issuedA, purchased: 2 })
    expect(issuedA).toBeLessThanOrEqual(2)
    // Every unit traces to exactly one certificate of ITS event.
    for (const e of [a, b]) {
      const ids = (await certs(e)).map(d => `cert_${d.id}`).sort()
      expect(await usageIds(e.d)).toEqual(ids)
    }
  }, T)

  it('RD-E360-P5 · certificates restricted by a Super Admin: nothing is claimed, used or created; an issued one stays', async () => {
    const e = await event(3)
    const ctl = adminDb.doc(`eventAdminControls/${e.slug}`)
    try {
      const first = await participant(e), second = await participant(e)
      await issue(e, first)
      await ctl.set({ serviceRestrictions: { certificates: { restricted: true } } })
      await expect(issue(e, second)).rejects.toMatchObject({ name: 'ServiceRestrictedError', service: 'certificates' })
      expect((await (await claimRef(e, second)).get()).exists).toBe(false)
      expect([(await ledger(e.d)).consumed, (await certs(e)).length]).toEqual([1, 1])
      await issue(e, first)                                                // already issued ⇒ still returned, not a new one
      const before = (await certs(e))[0]
      expect(await G.regenerateCertificate(before.id)).toMatchObject({ ok: false, error: expect.stringContaining('restricted') })
      expect((await certs(e))[0].updateTime!.isEqual(before.updateTime!)).toBe(true)
      await ctl.set({ serviceRestrictions: { certificates: { restricted: false }, whatsapp: { restricted: true } } })
      await issue(e, second)                                               // allowed again; another service does not matter
      expect([(await ledger(e.d)).consumed, (await certs(e)).length]).toEqual([2, 2])
    } finally { await ctl.delete() }
  }, T)
})
