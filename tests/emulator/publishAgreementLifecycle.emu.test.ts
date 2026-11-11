// RD-B7 · Task 9 (emulator) — the organizer Publish Agreement across EVERY publishing act, end to end
// on real Firestore through the real routes: first publish, resubmit after changes were requested,
// republish after unpublishing, admin approval, and donation-campaign publish. Identity is mocked at
// the token boundary (a team member can act for the workspace owner); the publishing mode is forced
// to manual review; Razorpay is a stub that is never asked for an order; email / WhatsApp senders
// are stubbed. Pure rules and source wiring: tests/unit/batch7PublishAgreement.test.ts.

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { FULL_PUBLISH_AGREEMENT } from '../helpers/publishAgreement'
import { ORGANIZER_AGREEMENT_VERSION, AGREEMENT_ACCEPTANCES_COLLECTION } from '@/lib/legal/organizerAgreement'

const h = vi.hoisted(() => ({ caller: '', workspace: '', admin: '' }))

vi.mock('@/lib/razorpay/client', () => ({
  RAZORPAY_KEY_ID: 'rzp_test_b7', RAZORPAY_KEY_SECRET: 'b7',
  razorpay: {
    orders: { create: async () => { throw new Error('the agreement suite never creates a payment order') }, fetchPayments: async () => ({ items: [] }) },
    payments: { fetch: async () => { throw new Error('no payment') }, refund: async () => { throw new Error('never refunds') } },
  },
}))
vi.mock('@/lib/team/access', async orig => ({
  ...(await orig<typeof import('@/lib/team/access')>()),
  verifyCaller: async () => (h.caller ? { uid: h.caller, email: null } : null),
}))
vi.mock('@/lib/team/workspace', async orig => {
  // h.workspace ≠ h.caller ⇒ a team member acting for the workspace owner.
  const ctx = () => ({ callerUid: h.caller, workspaceUid: h.workspace || h.caller, role: h.workspace && h.workspace !== h.caller ? 'manager' : 'owner',
    permissions: ['events'], isOwner: !h.workspace || h.workspace === h.caller, eventIds: [], isStaffCredential: false })
  return {
    ...(await orig<typeof import('@/lib/team/workspace')>()),
    resolveWorkspaceUid: async () => ctx(),
    authorizeWorkspace:  async () => (h.caller ? { ...ctx(), ok: true, status: 200, error: '' } : { ok: false, status: 401, error: 'Unauthorized' }),
  }
})
vi.mock('@/lib/admin/auth', () => ({
  resolveAdminUid:      async () => h.admin || null,
  resolveSuperAdminUid: async () => h.admin || null,
  legacyAdminClaimOnly: async () => false,
}))
vi.mock('@/lib/platform/publishing', async orig => ({
  ...(await orig<typeof import('@/lib/platform/publishing')>()),
  getPublishingMode: async () => 'manual',
}))
vi.mock('@/lib/events/eventTypeAvailabilityServer', async orig => ({
  ...(await orig<typeof import('@/lib/events/eventTypeAvailabilityServer')>()),
  getEventTypeAvailability: async () => ({ availability: Object.fromEntries((await import('@/lib/events/eventTypeAvailability')).EVENT_TYPE_IDS.map(t => [t, true])), unavailable: false }),
}))
vi.mock('next/server', async orig => ({ ...(await orig<typeof import('next/server')>()), after: () => undefined }))
vi.mock('@/lib/events/reviewNotifications', async orig => ({
  ...(await orig<typeof import('@/lib/events/reviewNotifications')>()),
  sendEventReviewEmail: async () => undefined,
}))
vi.mock('@/lib/notifications/organizerWhatsApp', () => ({ sendOrganizerWhatsApp: async () => undefined }))
vi.mock('@/lib/notifications/outbox', async orig => ({ ...(await orig<typeof import('@/lib/notifications/outbox')>()), scheduleOutboxDelivery: () => undefined }))

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 180_000
const P = `b7${process.pid}`
const ORG = `${P}-org`, MEMBER = `${P}-member`, ADMIN = `${P}-admin`
type Json = Record<string, unknown>
const AGREE = FULL_PUBLISH_AGREEMENT
const ITEMS = { accurateInformation: true, settlementFeePolicy: true, termsOfService: true, privacyPolicy: true }

/** A draft that passes every publish requirement (free capacity 100 ⇒ no payment). */
function draftDoc(id: string, type: string, extra: Json = {}): Json {
  return {
    id, uid: ORG, status: 'draft', lifecycleStatus: 'draft', currentStep: 7, completedValues: Array(9).fill(null),
    eventType: type, eventSubtype: type === 'sports' ? 'marathon' : null, customEventSubtype: null, campaignType: 'event_only', linkedCampaign: null,
    visibility: 'public', accessControl: { type: 'open', approvedContacts: [], confirmationMode: 'auto' },
    pricing: { eventType: 'paid', feeModel: 'organizer_pays', passes: [{
      id: 'pass_0', name: 'Entry', code: 'ENTRY', description: 'General entry.', type: 'paid', price: 1500,
      earlyBirdEnabled: false, earlyBirdPrice: null, earlyBirdEndDate: '', unlimited: true, quantity: null,
      minPurchase: 1, maxPurchase: 5, hideWhenSoldOut: false, salesStartDate: '2026-01-01', salesEndDate: '2099-12-30',
      showRemainingSeats: true, visibility: 'public', featured: false, benefits: ['Kit'], customBenefits: [],
      raceDetails: null, eventType: type, eventSubtype: type === 'sports' ? 'running' : null,
      advancedSettings: { taxes: [], fees: [], coupons: [], discounts: [] }, status: 'active' }] },
    registrationForm: { template: 'standard', fields: [
      { id: 'f0', label: 'T-shirt size', type: 'select', required: true, placeholder: '', helpText: '', options: ['S', 'M', 'L'], linkedPassIds: [] }] },
    eventDetails: {
      info: { name: `Agreement ${id}`, tagline: 'Publish agreement',
        description: 'An event used to verify the organizer Publish Agreement end to end on the emulator. '.repeat(3),
        coverImage: 'https://example.test/cover.jpg', logoUrl: 'https://example.test/logo.png', socialLinks: [] },
      schedule: { startDate: '2099-12-31', startTime: '06:00', endDate: '2099-12-31', endTime: '12:00', timezone: 'Asia/Kolkata' },
      venue: { type: 'physical', physical: { name: 'Cubbon Park', address: 'MG Road', city: 'Bengaluru', state: 'Karnataka' } },
      organizer: { name: 'Agreement Events', email: 'agreement@example.test', phone: '+919999999999', website: 'https://example.test' },
    },
    communicationBilling: null, licenseTier: 'free', publishedAt: null, registrationCapacity: 100,
    createdAt: new Date('2026-01-01T00:00:00Z'), updatedAt: new Date('2026-01-01T00:00:00Z'),
    ...extra,
  }
}

function campaignDetails(title: string) {
  const end = new Date(Date.now() + 30 * 86_400_000).toISOString().split('T')[0]
  return {
    basics: { title, tagline: '', story: 'x'.repeat(120) },
    media: { coverImageUrl: null, promoVideoUrl: null },
    beneficiary: { name: 'Beneficiary', type: 'individual', description: '', ngoName: '', ngoRegistrationNo: '' },
    goal: { targetAmountRupees: 5000, startDate: new Date().toISOString().split('T')[0], endDate: end, allowOverFunding: true, showGoalAmount: true },
    organizer: { name: 'Organizer', email: 'organizer@registerdesk.test', phone: '', website: '' },
    taxConfig: { enabled: false, organizationPan: '', registrationNumber: '', certificateUrl: null, certificateExpiry: '' },
  }
}

describeEmu('RD-B7 · Publish Agreement on every publishing act', () => {
  let db: import('firebase-admin/firestore').Firestore
  type R = (req: NextRequest, ctx?: { params: Promise<Record<string, string>> }) => Promise<Response>
  let publish: R, review: R, resubmit: R, republish: R, status: R, campaignPublish: R
  const drafts = new Set<string>(), slugs = new Set<string>(), campaigns = new Set<string>()
  let seq = 0

  const req = (body?: unknown) => new NextRequest('http://localhost/api/test', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer t' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const p = (k: string, v: string) => ({ params: Promise.resolve({ [k]: v }) })
  const json = async (r: Response) => ({ status: r.status, body: await r.json().catch(() => ({})) as Json })
  const asOrg = () => { h.caller = ORG; h.workspace = ''; h.admin = '' }
  const asMember = () => { h.caller = MEMBER; h.workspace = ORG; h.admin = '' }
  const asAdmin = () => { h.admin = ADMIN; h.caller = ''; h.workspace = '' }
  const nextId = () => { const id = `${P}-d${++seq}`; drafts.add(id); return id }
  const log = async (eventId: string) => (await db.collection(AGREEMENT_ACCEPTANCES_COLLECTION).where('eventId', '==', eventId).get()).docs.map(d => d.data() as Json)
  const draft = async (id: string) => (await db.doc(`users/${ORG}/eventDrafts/${id}`).get()).data()!
  const live = async (slug: string) => (await db.doc(`events/${slug}`).get()).data()!
  const cycleOf = async (slug: string) => (await live(slug)).reviewCycleId as string | undefined

  /** Draft → first publish (with the agreement) → pending review. */
  async function submitted(type = 'conference') {
    const id = nextId()
    await db.doc(`users/${ORG}/eventDrafts/${id}`).set(draftDoc(id, type))
    asOrg()
    const r = await json(await publish(req({ draftId: id, agreement: AGREE })))
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    const slug = r.body.slug as string
    slugs.add(slug)
    return { id, slug }
  }
  async function requestChanges(slug: string) {
    asAdmin()
    const r = await json(await review(req({ action: 'request_changes', comment: 'Please add the venue landmark.', reviewCycleId: await cycleOf(slug) }), p('slug', slug)))
    expect(r.status, JSON.stringify(r.body)).toBe(200)
  }
  async function approve(slug: string) {
    asAdmin()
    return json(await review(req({ action: 'approve', reviewCycleId: (await cycleOf(slug)) ?? null }), p('slug', slug)))
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    publish         = (await import('@/app/api/events/publish/route')).POST as R
    review          = (await import('@/app/api/admin/events/[slug]/review/route')).POST as R
    resubmit        = (await import('@/app/api/organizer/events/[eventId]/resubmit/route')).POST as R
    republish       = (await import('@/app/api/organizer/events/[eventId]/republish/route')).POST as R
    status          = (await import('@/app/api/organizer/events/[eventId]/status/route')).POST as R
    campaignPublish = (await import('@/app/api/campaigns/publish/route')).POST as R
    for (const u of [ORG, MEMBER]) {
      await db.doc(`users/${u}`).set({ uid: u, email: `${u}@rd.test`, name: u, role: 'organizer', workspaceOwner: u === ORG, accountStatus: 'active', emailVerified: true })
    }
  }, T)

  afterAll(async () => {
    if (!db) return
    for (const id of drafts) {
      await db.doc(`users/${ORG}/eventDrafts/${id}`).delete().catch(() => null)
      for (const row of (await db.collection(AGREEMENT_ACCEPTANCES_COLLECTION).where('eventId', '==', id).get()).docs) await row.ref.delete().catch(() => null)
    }
    for (const s of slugs) {
      for (const sub of ['reviewHistory', 'reviewCycles']) {
        for (const d of (await db.collection(`events/${s}/${sub}`).get()).docs) await d.ref.delete().catch(() => null)
      }
      await db.doc(`events/${s}`).delete().catch(() => null)
      await db.doc(`registrationCounters/${s}`).delete().catch(() => null)
    }
    for (const c of campaigns) {
      await db.doc(`users/${ORG}/campaignDrafts/${c}`).delete().catch(() => null)
      for (const row of (await db.collection(AGREEMENT_ACCEPTANCES_COLLECTION).where('eventId', '==', c).get()).docs) await row.ref.delete().catch(() => null)
    }
    for (const d of (await db.collection('donationCampaigns').where('uid', '==', ORG).get()).docs) await d.ref.delete().catch(() => null)
    // The review alerts this suite stages (delivery is stubbed) — only this run's own rows, by event name.
    for (const d of (await db.collection('notificationOutbox').where('status', '==', 'pending').get()).docs) {
      if (String(d.get('subject') ?? '').includes(`Agreement ${P}-`)) await d.ref.delete().catch(() => null)
    }
    for (const u of [ORG, MEMBER]) await db.doc(`users/${u}`).delete().catch(() => null)
  }, T)

  it('first publish · each item missing on its own, a stale version, or no agreement is refused with NOTHING written', async () => {
    const id = nextId()
    await db.doc(`users/${ORG}/eventDrafts/${id}`).set(draftDoc(id, 'conference'))
    asOrg()
    const tries: Array<[unknown, number, string]> = [
      [undefined, 422, 'AGREEMENT_REQUIRED'],
      ...Object.keys(ITEMS).map(k => [{ ...AGREE, [k]: false }, 422, 'AGREEMENT_REQUIRED'] as [unknown, number, string]),
      [{ ...ITEMS }, 409, 'AGREEMENT_VERSION_STALE'],
      [{ ...ITEMS, version: '2025-01-01' }, 409, 'AGREEMENT_VERSION_STALE'],
      [{ ...ITEMS, version: 20261030 }, 409, 'AGREEMENT_VERSION_STALE'],
    ]
    for (const [agreement, code, reason] of tries) {
      const r = await json(await publish(req({ draftId: id, ...(agreement === undefined ? {} : { agreement }) })))
      expect(r.status, JSON.stringify(agreement)).toBe(code)
      expect(r.body.reason).toBe(reason)
    }
    const d = await draft(id)
    expect(d.status).toBe('draft')
    expect(d.publishedAt).toBeNull()
    expect(d.publishAgreement).toBeUndefined()
    expect(await log(id)).toEqual([])
  }, T)

  it('draft resume · an acceptance already on the draft (even a current one) is never reused for a new act', async () => {
    const id = nextId()
    await db.doc(`users/${ORG}/eventDrafts/${id}`).set(draftDoc(id, 'conference', {
      publishAgreement: { items: ITEMS, version: ORGANIZER_AGREEMENT_VERSION, acceptedBy: ORG, organizerUid: ORG, eventId: id, action: 'publish' },
    }))
    asOrg()
    const r = await json(await publish(req({ draftId: id })))
    expect(r.status).toBe(422)
    expect(r.body.reason).toBe('AGREEMENT_REQUIRED')
    expect((await draft(id)).status).toBe('draft')
  }, T)

  it('every event type · the first publish records the versioned acceptance on draft + event + log', async () => {
    for (const type of ['conference', 'sports', 'workshop', 'meetup', 'custom']) {
      const { id, slug } = await submitted(type)
      for (const rec of [(await draft(id)).publishAgreement, (await live(slug)).publishAgreement]) {
        expect(rec, type).toMatchObject({ items: ITEMS, version: ORGANIZER_AGREEMENT_VERSION, organizerUid: ORG, acceptedBy: ORG, eventId: id, action: 'publish' })
      }
      const rows = await log(id)
      expect(rows, type).toHaveLength(1)
      expect(rows[0]).toMatchObject({ action: 'publish', eventSlug: slug, version: ORGANIZER_AGREEMENT_VERSION })
    }
  }, T)

  it('resubmit · refused without / with a stale agreement (event stays changes_requested); accepted with it; a team member is recorded as the acceptor', async () => {
    const { id, slug } = await submitted()
    await requestChanges(slug)
    asMember()
    for (const [agreement, code, reason] of [[undefined, 422, 'AGREEMENT_REQUIRED'], [{ ...AGREE, privacyPolicy: false }, 422, 'AGREEMENT_REQUIRED'], [{ ...ITEMS, version: 'old' }, 409, 'AGREEMENT_VERSION_STALE']] as const) {
      const r = await json(await resubmit(req(agreement === undefined ? {} : { agreement }), p('eventId', id)))
      expect(r.status, JSON.stringify(agreement)).toBe(code)
      expect(r.body.reason).toBe(reason)
    }
    expect((await live(slug)).lifecycleStatus).toBe('changes_requested')
    expect(await log(id)).toHaveLength(1)

    const t0 = Date.now()
    const forged = { ...AGREE, acceptedBy: 'forged', organizerUid: 'forged', eventId: 'forged', acceptedAt: '2020-01-01T00:00:00Z' }
    const ok = await json(await resubmit(req({ agreement: forged, acceptedBy: 'forged', acceptedAt: 'forged' }), p('eventId', id)))
    expect(ok.status, JSON.stringify(ok.body)).toBe(200)
    expect((await live(slug)).lifecycleStatus).toBe('pending_review')
    for (const rec of [(await draft(id)).publishAgreement, (await live(slug)).publishAgreement] as Json[]) {
      expect(rec).toMatchObject({ items: ITEMS, version: ORGANIZER_AGREEMENT_VERSION, organizerUid: ORG, acceptedBy: MEMBER, eventId: id, action: 'resubmit' })
      expect((rec.acceptedAt as { toMillis(): number }).toMillis()).toBeGreaterThanOrEqual(t0 - 5_000)   // server time, not the forged 2020
    }
    const rows = await log(id)
    expect(rows.map(r => r.action).sort()).toEqual(['publish', 'resubmit'])   // append-only: the first acceptance is kept

    // A duplicate resubmission (already in review) is refused and records nothing.
    const dup = await json(await resubmit(req({ agreement: AGREE }), p('eventId', id)))
    expect(dup.status).not.toBe(200)
    expect(await log(id)).toHaveLength(2)

    // …and approval of the resubmitted event goes through.
    expect((await approve(slug)).status).toBe(200)
    expect((await live(slug)).lifecycleStatus).toBe('published')
  }, T)

  it('admin approval · refused (409 AGREEMENT_NOT_ON_RECORD) when the submission has no acceptance, nothing changes; a legacy unversioned record is enough', async () => {
    const { id, slug } = await submitted('sports')
    await db.doc(`events/${slug}`).update({ publishAgreement: null })             // a submission from before the agreement was recorded
    await db.doc(`users/${ORG}/eventDrafts/${id}`).update({ publishAgreement: null })
    const refused = await approve(slug)
    expect(refused.status).toBe(409)
    expect(refused.body.code).toBe('AGREEMENT_NOT_ON_RECORD')
    expect((await live(slug)).lifecycleStatus).toBe('pending_review')
    // Rejecting / requesting changes are unaffected (the organizer's resubmission then records one).
    // A legacy record (RD-EVENT-COMMERCE-05F: items, no version) is accepted as the edition in force then.
    await db.doc(`events/${slug}`).update({ publishAgreement: { items: ITEMS, documents: { termsOfService: '/terms', privacyPolicy: '/privacy' }, acceptedBy: ORG } })
    const ok = await approve(slug)
    expect(ok.status, JSON.stringify(ok.body)).toBe(200)
    expect((await live(slug)).lifecycleStatus).toBe('published')
  }, T)

  it('republish · after unpublishing, refused without / with a stale agreement; accepted with it and back in review', async () => {
    const { id, slug } = await submitted('workshop')
    expect((await approve(slug)).status).toBe(200)
    asOrg()
    expect((await json(await status(req({ action: 'unpublish' }), p('eventId', id)))).status).toBe(200)
    for (const [agreement, code] of [[undefined, 422], [{ ...AGREE, accurateInformation: false }, 422], [{ ...ITEMS }, 409]] as const) {
      const r = await json(await republish(req(agreement === undefined ? {} : { agreement }), p('eventId', id)))
      expect(r.status, JSON.stringify(agreement)).toBe(code)
    }
    expect((await live(slug)).lifecycleStatus).toBe('unpublished')
    const ok = await json(await republish(req({ agreement: AGREE }), p('eventId', id)))
    expect(ok.status, JSON.stringify(ok.body)).toBe(200)
    expect((await live(slug)).lifecycleStatus).toBe('pending_review')
    expect((await live(slug)).publishAgreement).toMatchObject({ action: 'republish', version: ORGANIZER_AGREEMENT_VERSION, acceptedBy: ORG })
    expect((await log(id)).map(r => r.action).sort()).toEqual(['publish', 'republish'])
    expect((await approve(slug)).status).toBe(200)
  }, T)

  it('RD-B11 D3 · a FREE event with a linked DONATION campaign requires the fee-policy item (3 items refused, nothing written)', async () => {
    const id = nextId()
    const base = draftDoc(id, 'custom')
    const pass = { ...((base.pricing as Json).passes as Json[])[0], type: 'free', price: 0 }
    await db.doc(`users/${ORG}/eventDrafts/${id}`).set({
      ...base, pricing: { ...(base.pricing as Json), eventType: 'free', passes: [pass] },
      campaignType: 'event_plus_donation', linkedCampaign: { enabled: true },
    })
    asOrg()
    const three = { accurateInformation: true, termsOfService: true, privacyPolicy: true, version: ORGANIZER_AGREEMENT_VERSION }
    const r = await json(await publish(req({ draftId: id, agreement: three })))
    expect(r.status, JSON.stringify(r.body)).toBe(422)
    expect(r.body.reason).toBe('AGREEMENT_REQUIRED')
    const d = await draft(id)
    expect(d.status).toBe('draft')
    expect(d.publishAgreement).toBeUndefined()
    expect(await log(id)).toEqual([])
    // Admin approval applies the same rule to a live event with a linked campaign: a 3-item (free)
    // acceptance does not cover it.
    const { hasRecordedAcceptance, feePolicyApplies } = await import('@/lib/legal/organizerAgreement')
    expect(hasRecordedAcceptance({ items: { accurateInformation: true, termsOfService: true, privacyPolicy: true } },
      { paidEvent: feePolicyApplies({ pricing: { eventType: 'free' }, linkedCampaignSlug: 'x' }) })).toBe(false)
  }, T)

  it('a free event needs the three applicable items (no fee policy) on resubmit too', async () => {
    const id = nextId()
    const base = draftDoc(id, 'meetup')
    const pass = { ...((base.pricing as Json).passes as Json[])[0], type: 'free', price: 0 }
    await db.doc(`users/${ORG}/eventDrafts/${id}`).set({ ...base, pricing: { ...(base.pricing as Json), eventType: 'free', passes: [pass] } })
    asOrg()
    const three = { accurateInformation: true, termsOfService: true, privacyPolicy: true, version: ORGANIZER_AGREEMENT_VERSION }
    const r = await json(await publish(req({ draftId: id, agreement: three })))
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    const slug = r.body.slug as string
    slugs.add(slug)
    await requestChanges(slug)
    asOrg()
    expect((await json(await resubmit(req({ agreement: { ...three, privacyPolicy: false } }), p('eventId', id)))).status).toBe(422)
    const ok = await json(await resubmit(req({ agreement: three }), p('eventId', id)))
    expect(ok.status, JSON.stringify(ok.body)).toBe(200)
    expect((await live(slug)).publishAgreement.items).toEqual({ accurateInformation: true, termsOfService: true, privacyPolicy: true })
    expect((await approve(slug)).status).toBe(200)
  }, T)

  it('donation campaign · all four items + the current version; recorded on the campaign, the draft and the log, exactly once', async () => {
    const draftId = `${P}cmpgn${++seq}`
    campaigns.add(draftId)
    await db.doc(`users/${ORG}/campaignDrafts/${draftId}`).set({ status: 'draft', campaignType: 'donation_only', campaignDetails: campaignDetails(`Agreement Campaign ${process.pid}`), donationSettings: null, publishedCampaignId: null, publishedSlug: null })
    asOrg()
    for (const [agreement, code] of [[undefined, 422], [{ ...AGREE, settlementFeePolicy: false }, 422], [{ ...ITEMS, version: '2025-01-01' }, 409]] as const) {
      const r = await json(await campaignPublish(req({ draftId, ...(agreement === undefined ? {} : { agreement }) })))
      expect(r.status, JSON.stringify(agreement)).toBe(code)
    }
    expect((await db.doc(`users/${ORG}/campaignDrafts/${draftId}`).get()).data()!.status).toBe('draft')
    expect(await log(draftId)).toEqual([])

    const ok = await json(await campaignPublish(req({ draftId, agreement: { ...AGREE, acceptedBy: 'forged' } })))
    expect(ok.status, JSON.stringify(ok.body)).toBe(200)
    const slug = ok.body.slug as string
    const rec = { items: ITEMS, version: ORGANIZER_AGREEMENT_VERSION, organizerUid: ORG, acceptedBy: ORG, eventId: draftId, action: 'campaign_publish' }
    expect((await db.doc(`donationCampaigns/${slug}`).get()).data()!.publishAgreement).toMatchObject(rec)
    expect((await db.doc(`users/${ORG}/campaignDrafts/${draftId}`).get()).data()!.publishAgreement).toMatchObject(rec)
    // A duplicate submission is ALREADY_PUBLISHED and records nothing more.
    const dup = await json(await campaignPublish(req({ draftId, agreement: AGREE })))
    expect(dup.status).toBe(409)
    expect(dup.body.reason).toBe('ALREADY_PUBLISHED')
    expect(await log(draftId)).toHaveLength(1)
  }, T)
})
