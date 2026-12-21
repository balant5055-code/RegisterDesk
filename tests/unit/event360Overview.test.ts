// RD-E360-P1 · Event 360 Overview — service allowances, effective features and health, decided from facts.
//
// Pins: every figure is one the ledger / counters / licence actually hold (zero, unlimited and unavailable
// are different answers); each feature uses the live path's precedence (an unset field resolves to the
// live default, never to a guess); health only goes yellow / red on data that says so, with a reason and
// a destination; and a ledger that belongs to another organizer is never counted for this event.

import { describe, it, expect, vi } from 'vitest'

vi.mock('@/lib/env', async orig => ({ ...(await orig<object>()), FIREBASE_STORAGE_BUCKET: 'demo-registerdesk.appspot.com' }))
vi.mock('@/lib/firebase/admin', () => ({ adminAuth: {}, adminDb: { doc: () => ({}), collection: () => ({ doc: () => ({}) }) } }))

import {
  buildServices, buildFeatures, buildHealth, registrationService, ledgerService, mediaService, usagePercent,
  pdfBrandingFeature, couponsFeature, participantUploadsFeature,
  certificatesFeature, photoUploadsFeature, waitlistFeature, licenseHealth, paymentsHealth,
  type OverviewFacts, type LedgerRead, type CounterFacts,
} from '@/lib/admin/event360Overview'
import type { ServiceLedgerDoc } from '@/lib/licensing/serviceAllowanceLedger'

const UID = 'org-a'
const DRAFT = 'd_event_a'
const logo = (uid = UID) => `https://firebasestorage.googleapis.com/v0/b/demo-registerdesk.appspot.com/o/${encodeURIComponent(`organizer-assets/${uid}/logo.png`)}?alt=media&token=t`

const counters = (o: Partial<CounterFacts> = {}): CounterFacts =>
  ({ confirmed: 40, pending: 0, cancelled: 2, rejected: 1, reserved: 0, checkedIn: 10, complete: true, ...o })

const ledger = (o: Partial<ServiceLedgerDoc> = {}): LedgerRead =>
  ({ status: 'ok', ledger: { draftId: DRAFT, organizerUid: UID, ...o } as ServiceLedgerDoc })

const photos = (capacity: number, used: number) =>
  ({ capacity, used, remaining: Math.max(0, capacity - used), max: 3000, maxAdditional: 3000 - capacity, stored: used, inFlight: 0 })

function facts(o: Partial<OverviewFacts> = {}, platform: Partial<OverviewFacts['platform']> = {}): OverviewFacts {
  return {
    event: {
      uid: UID, draftId: DRAFT,
      pricing: { whatsappEnabled: true },
      eventDetails: { organizer: { name: 'Acme Events' } },
    },
    ownerUid: UID, draftId: DRAFT, accountLogo: logo(),
    license: { registrationLimit: 100, used: 40 },
    counters: counters(),
    ledger: ledger({ whatsapp: { purchased: 200, consumed: 50, onExhausted: 'block' }, certificates: { purchased: 100, consumed: 0, onExhausted: 'block' } }),
    photos: photos(500, 120),
    controls: undefined,
    couponCount: 3,
    ...o,
    platform: {
      whatsappProviderConfigured: true, whatsappEnabled: true, whatsappQrEnabled: true,
      flags: { brandedTickets: true, coupons: true, certificates: true },
      participantUploads: { enabled: true, status: 'enabled' },
      ...platform,
    },
  }
}

const feat = (f: OverviewFacts, key: string) => {
  const s = buildServices(f)
  return buildFeatures(f, s).find(x => x.key === key)!
}

// ─── Allowance calculations ─────────────────────────────────────────────────────

describe('service allowances', () => {
  it('usagePercent: rounded share, null without a finite positive allocation', () => {
    expect(usagePercent(50, 200)).toBe(25)
    expect(usagePercent(1, 3)).toBe(33)
    expect(usagePercent(5, 0)).toBeNull()
    expect(usagePercent(5, null)).toBeNull()
    expect(usagePercent(null, 10)).toBeNull()
  })

  it('WhatsApp: allocated = bought + carried in; remaining subtracts moved-out and held units', () => {
    const s = ledgerService('whatsapp', ledger({
      whatsapp: { purchased: 200, consumed: 50, onExhausted: 'block', carriedIn: 20, carriedOut: 10, refunded: 5 },
      refundHold: { orderId: 'o1', units: { whatsapp: 15 } },
    }), DRAFT)
    expect(s).toMatchObject({ state: 'available', allocated: 220, consumed: 50, carriedInUnits: 20, movedOutUnits: 15, heldUnits: 15, usagePercent: 23 })
    expect(s.remaining).toBe(220 - 50 - 15 - 15)   // 140
    expect(s.source).toBe(`eventServiceAllowances/${DRAFT}.whatsapp`)
  })

  it('distinguishes zero allowance, missing ledger, unreadable, foreign ledger and no draft', () => {
    expect(ledgerService('whatsapp', ledger(), DRAFT)).toMatchObject({ state: 'not_purchased', allocated: 0, remaining: 0, usagePercent: null })
    expect(ledgerService('certificates', { status: 'missing' }, DRAFT)).toMatchObject({ state: 'not_purchased', allocated: 0, consumed: 0 })
    for (const status of ['unreadable', 'not_owned', 'no_draft'] as const) {
      expect(ledgerService('whatsapp', { status }, DRAFT)).toMatchObject({ state: 'unavailable', allocated: null, consumed: null, remaining: null, usagePercent: null })
    }
  })

  it('low at 90 % used, exhausted when nothing is left', () => {
    expect(ledgerService('certificates', ledger({ certificates: { purchased: 100, consumed: 90, onExhausted: 'block' } }), DRAFT).state).toBe('low')
    expect(ledgerService('certificates', ledger({ certificates: { purchased: 100, consumed: 89, onExhausted: 'block' } }), DRAFT).state).toBe('available')
    expect(ledgerService('certificates', ledger({ certificates: { purchased: 100, consumed: 100, onExhausted: 'block' } }), DRAFT)).toMatchObject({ state: 'exhausted', remaining: 0 })
  })

  it('registrations: unlimited, no licence and a finite limit are three different answers', () => {
    expect(registrationService({ registrationLimit: null, used: 40 }, counters())).toMatchObject({ state: 'unlimited', allocated: null, consumed: 40, remaining: null })
    expect(registrationService(null, counters())).toMatchObject({ state: 'no_license', allocated: null, consumed: 40 })
    expect(registrationService({ registrationLimit: 100, used: 40 }, counters())).toMatchObject({ state: 'available', allocated: 100, remaining: 60, usagePercent: 40 })
    expect(registrationService({ registrationLimit: 100, used: 95 }, counters())).toMatchObject({ state: 'low', remaining: 5 })
    expect(registrationService({ registrationLimit: 100, used: 100 }, counters())).toMatchObject({ state: 'exhausted', remaining: 0, usagePercent: 100 })
    expect(registrationService({ registrationLimit: 100, used: 40 }, counters({ reserved: 3 })).note).toMatch(/3 seat/)
  })

  it('photos: capacity and use from the photo figures; unreadable counts are unavailable, not zero', () => {
    expect(mediaService(ledger(), DRAFT, photos(500, 120))).toMatchObject({ state: 'available', allocated: 500, consumed: 120, remaining: 380, usagePercent: 24 })
    expect(mediaService(ledger(), DRAFT, photos(0, 0))).toMatchObject({ state: 'not_purchased', allocated: 0 })
    expect(mediaService(ledger(), DRAFT, photos(100, 100))).toMatchObject({ state: 'exhausted', remaining: 0 })
    expect(mediaService(ledger(), DRAFT, null)).toMatchObject({ state: 'unavailable', allocated: null })
    expect(mediaService({ status: 'not_owned' }, DRAFT, photos(500, 1))).toMatchObject({ state: 'unavailable' })
  })

  it('services come in a fixed order', () => {
    expect(buildServices(facts()).map(s => s.key)).toEqual(['registrations', 'whatsapp', 'certificates', 'media'])
  })
})

// ─── Effective feature status ───────────────────────────────────────────────────

describe('effective features', () => {
  it('eight features, each with a state, a reason and a source', () => {
    const f = facts()
    const list = buildFeatures(f, buildServices(f))
    expect(list.map(x => x.key)).toEqual(['whatsappQr', 'whatsappNotifications', 'pdfBranding', 'coupons', 'participantUploads', 'certificates', 'photoUploads', 'waitlist'])
    for (const x of list) { expect(x.reason).toBeTruthy(); expect(x.source).toBeTruthy() }
  })

  it('WhatsApp: platform before event before capacity — the order the send path checks', () => {
    expect(feat(facts({}, { whatsappProviderConfigured: false }), 'whatsappNotifications').state).toBe('not_available')
    expect(feat(facts({}, { whatsappEnabled: false }), 'whatsappNotifications').state).toBe('not_available')
    expect(feat(facts({}, { whatsappEnabled: null }), 'whatsappNotifications').state).toBe('not_available')
    expect(feat(facts({ event: { ...facts().event, pricing: {} } }), 'whatsappNotifications').state).toBe('off')   // unset ⇒ not enabled
    expect(feat(facts({ ledger: ledger() }), 'whatsappNotifications')).toMatchObject({ state: 'not_available', reason: expect.stringMatching(/No WhatsApp capacity/) })
    expect(feat(facts({ ledger: ledger({ whatsapp: { purchased: 10, consumed: 10, onExhausted: 'block' } }) }), 'whatsappNotifications').reason).toMatch(/used up/)
    expect(feat(facts(), 'whatsappNotifications')).toMatchObject({ state: 'on', reason: expect.stringMatching(/150 message/) })
  })

  it('WhatsApp categories: never set ⇒ on (the live default); explicit false ⇒ off', () => {
    const ev = (categories: Record<string, boolean>) => ({ ...facts().event, whatsappNotifications: { version: 1, categories } })
    expect(feat(facts({ event: ev({ paidConfirmation: false }) }), 'whatsappNotifications')).toMatchObject({ state: 'on', reason: expect.stringMatching(/except paid/) })
    expect(feat(facts({ event: ev({ freeConfirmation: false, paidConfirmation: false, approvalConfirmation: false }) }), 'whatsappNotifications').state).toBe('off')
    expect(feat(facts(), 'whatsappQr').state).toBe('on')
    expect(feat(facts({ event: ev({ qrTicket: false }) }), 'whatsappQr').state).toBe('off')
    expect(feat(facts({}, { whatsappQrEnabled: false }), 'whatsappQr').state).toBe('not_available')
    expect(feat(facts({ ledger: ledger() }), 'whatsappQr').state).toBe('not_available')   // no capacity, no QR either
  })

  it('PDF branding: platform flag, organizer switch, name, then event logo before account logo', () => {
    expect(pdfBrandingFeature(facts()).state).toBe('on')
    expect(pdfBrandingFeature(facts({}, { flags: { brandedTickets: false, coupons: true, certificates: true } })).state).toBe('not_available')
    expect(pdfBrandingFeature(facts({}, { flags: null })).state).toBe('not_available')
    expect(pdfBrandingFeature(facts({ event: { ...facts().event, ticketBranding: { version: 1, surfaces: { pdf: false } } } })).state).toBe('off')
    expect(pdfBrandingFeature(facts({ event: { ...facts().event, ticketBranding: { version: 1, surfaces: { whatsapp: false } } } })).state).toBe('on')
    expect(pdfBrandingFeature(facts({ accountLogo: null })).reason).toMatch(/no logo/)
    expect(pdfBrandingFeature(facts({ accountLogo: 'https://example.com/logo.png' })).reason).toMatch(/another website/)
    expect(pdfBrandingFeature(facts({ accountLogo: logo('someone-else') })).state).toBe('not_available')
    const withEventLogo = { ...facts().event, eventDetails: { organizer: { name: 'Acme Events', logoUrl: logo() } } }
    expect(pdfBrandingFeature(facts({ event: withEventLogo, accountLogo: null })).reason).toMatch(/event logo/)
    expect(pdfBrandingFeature(facts({ event: { ...facts().event, eventDetails: { organizer: {} } } })).reason).toMatch(/organizer name/)
  })

  it('coupons: fail closed when a switch is unreadable; none created ⇒ not configured', () => {
    expect(couponsFeature(facts()).state).toBe('on')
    expect(couponsFeature(facts({ couponCount: 0 })).state).toBe('not_configured')
    expect(couponsFeature(facts({ couponCount: null })).state).toBe('on')
    expect(couponsFeature(facts({ controls: { couponsDisabled: true } })).state).toBe('off')
    expect(couponsFeature(facts({ controls: null })).state).toBe('not_available')
    expect(couponsFeature(facts({}, { flags: { brandedTickets: true, coupons: false, certificates: true } })).state).toBe('not_available')
  })

  it('participant uploads: missing admin control ⇒ off (the default); all three controls ⇒ on', () => {
    const allow = { ...facts().event, registrationForm: { registrationRules: { allowFileUpload: true } } }
    expect(participantUploadsFeature(facts()).state).toBe('off')
    expect(participantUploadsFeature(facts({ controls: { participantUploadsEnabled: true } })).state).toBe('not_configured')
    expect(participantUploadsFeature(facts({ controls: { participantUploadsEnabled: true }, event: allow })).state).toBe('on')
    expect(participantUploadsFeature(facts({ controls: null, event: allow })).state).toBe('off')
    expect(participantUploadsFeature(facts({ controls: { participantUploadsEnabled: true }, event: allow }, { participantUploads: { enabled: false, status: 'disabled' } })).state).toBe('not_available')
    expect(participantUploadsFeature(facts({ controls: { participantUploadsEnabled: true }, event: allow }, { participantUploads: { enabled: false, status: 'unreadable' } })).reason).toMatch(/could not be read/)
  })

  it('certificates: the decision generateCertificate makes', () => {
    const f = facts()
    expect(certificatesFeature(f, buildServices(f)[2])).toMatchObject({ state: 'on', reason: expect.stringMatching(/100 new/) })
    const none = facts({ ledger: ledger() })
    expect(certificatesFeature(none, buildServices(none)[2]).state).toBe('not_configured')
    const used = facts({ ledger: ledger({ certificates: { purchased: 5, consumed: 5, onExhausted: 'block' } }) })
    expect(certificatesFeature(used, buildServices(used)[2]).state).toBe('not_available')
    const off = facts({}, { flags: { brandedTickets: true, coupons: true, certificates: false } })
    expect(certificatesFeature(off, buildServices(off)[2]).reason).toMatch(/platform-wide/)
    const foreign = facts({ ledger: { status: 'not_owned' } })
    expect(certificatesFeature(foreign, buildServices(foreign)[2])).toMatchObject({ state: 'not_available', reason: expect.stringMatching(/another organizer/) })
  })

  it('photo uploads follow photo capacity', () => {
    expect(photoUploadsFeature(mediaService(ledger(), DRAFT, photos(500, 120))).state).toBe('on')
    expect(photoUploadsFeature(mediaService(ledger(), DRAFT, photos(0, 0))).state).toBe('not_configured')
    expect(photoUploadsFeature(mediaService(ledger(), DRAFT, photos(10, 10))).state).toBe('not_available')
    expect(photoUploadsFeature(mediaService(ledger(), DRAFT, null)).state).toBe('not_available')
  })

  it('waitlist: never configured, off, on with and without a limit, canonical over legacy', () => {
    const rules = (r: Record<string, unknown>) => ({ ...facts().event, registrationForm: { registrationRules: r } })
    expect(waitlistFeature(facts()).state).toBe('not_configured')
    expect(waitlistFeature(facts({ event: rules({ waitlistEnabled: false }) })).state).toBe('off')
    expect(waitlistFeature(facts({ event: rules({ waitlistEnabled: true, waitlistCapacity: 50 }) })).reason).toMatch(/50/)
    expect(waitlistFeature(facts({ event: rules({ waitlistEnabled: true }) })).reason).toMatch(/without a limit/)
    expect(waitlistFeature(facts({ event: { ...facts().event, waitlistEnabled: true } })).state).toBe('on')   // legacy fallback
  })
})

// ─── Health ─────────────────────────────────────────────────────────────────────

describe('health indicators', () => {
  const health = (f: OverviewFacts, lic: Parameters<typeof licenseHealth>[0] = { displayStatus: 'active', paymentStatus: 'paid', tier: 'capacity', hasOverrides: false, expired: false, refundState: null }) => {
    const s = buildServices(f)
    return buildHealth('event-a', lic, f.counters, s, buildFeatures(f, s), f.platform.flags?.brandedTickets === true)
  }
  const one = (list: ReturnType<typeof health>, key: string) => list.find(h => h.key === key)!

  it('eight indicators in a fixed order; a healthy event has no unexplained warnings', () => {
    const list = health(facts())
    expect(list.map(h => h.key)).toEqual(['registrations', 'payments', 'communications', 'tickets', 'attendance', 'certificates', 'media', 'license'])
    expect(list.every(h => h.level === 'green')).toBe(true)
    for (const h of list.filter(x => x.level === 'red' || x.level === 'yellow')) expect(h.explanation).toBeTruthy()
  })

  it('licence & capacity: refund wording unchanged, capacity limits, missing licence neutral', () => {
    const reg = registrationService({ registrationLimit: 100, used: 100 }, counters())
    const active = { displayStatus: 'active', paymentStatus: 'paid', tier: 'capacity', hasOverrides: false, expired: false, refundState: null }
    expect(licenseHealth({ ...active, refundState: { hold: { phase: 'unknown' } } }, reg)).toMatchObject({ level: 'red', detail: 'Refund outcome unconfirmed — sales blocked' })
    expect(licenseHealth(active, reg)).toMatchObject({ level: 'red', detail: 'At capacity (100/100)', target: { kind: 'tab', tab: 'governance' } })
    expect(licenseHealth(active, registrationService({ registrationLimit: 100, used: 92 }, counters())).level).toBe('yellow')
    expect(licenseHealth(null, reg)).toMatchObject({ level: 'neutral', detail: 'No licence' })
    const unread = registrationService(null, counters(), true)
    expect(unread).toMatchObject({ state: 'unavailable', allocated: null, consumed: 40 })
    expect(licenseHealth(null, unread).detail).toBe('Unavailable')
    expect(paymentsHealth(null, true).detail).toBe('Unavailable')
    expect(licenseHealth({ ...active, expired: true }, reg).detail).toBe('Licence expired')
    expect(paymentsHealth({ ...active, paymentStatus: 'refunding' })).toMatchObject({ level: 'yellow', detail: 'Refund in progress' })
    expect(paymentsHealth(null)).toMatchObject({ level: 'neutral', detail: 'No licence payment' })
  })

  it('registrations: reconciling is neutral, pending approvals are yellow', () => {
    expect(one(health(facts({ counters: counters({ complete: false }) })), 'registrations')).toMatchObject({ level: 'neutral', detail: 'Statistics reconciling' })
    expect(one(health(facts({ counters: counters({ pending: 4 }) })), 'registrations')).toMatchObject({ level: 'yellow', detail: '4 awaiting approval' })
    expect(one(health(facts({ counters: counters({ confirmed: 0 }) })), 'registrations').level).toBe('neutral')
  })

  it('attendance shows the share of confirmed; nobody yet is neutral', () => {
    expect(one(health(facts()), 'attendance').detail).toBe('10 checked in (25%)')
    expect(one(health(facts({ counters: counters({ checkedIn: 0 }) })), 'attendance').level).toBe('neutral')
  })

  it('communications: red with a Wallet link only when the organizer wants WhatsApp and capacity stops it', () => {
    const blocked = one(health(facts({ ledger: ledger() })), 'communications')
    expect(blocked).toMatchObject({ level: 'red', target: { kind: 'link', href: '/admin/wallet-management?tab=events&event=event-a' } })
    expect(one(health(facts({ event: { ...facts().event, pricing: {} } })), 'communications')).toMatchObject({ level: 'neutral', detail: 'Email only' })
    expect(one(health(facts({}, { whatsappEnabled: false })), 'communications').level).toBe('neutral')
    expect(one(health(facts({ ledger: ledger({ whatsapp: { purchased: 100, consumed: 95, onExhausted: 'block' } }) })), 'communications').level).toBe('yellow')
  })

  it('tickets: a logo problem is yellow only while branding is on platform-wide', () => {
    expect(one(health(facts({ accountLogo: null })), 'tickets')).toMatchObject({ level: 'yellow', explanation: expect.stringMatching(/no logo/) })
    expect(one(health(facts({ accountLogo: null }, { flags: { brandedTickets: false, coupons: true, certificates: true } })), 'tickets')).toMatchObject({ level: 'green', detail: 'PDF standard · WhatsApp QR' })
  })

  it('certificates and media: exhausted is red with a destination; none bought is neutral; unreadable is not a zero', () => {
    expect(one(health(facts({ ledger: ledger({ certificates: { purchased: 5, consumed: 5, onExhausted: 'block' } }) })), 'certificates').level).toBe('red')
    expect(one(health(facts({ ledger: ledger() })), 'certificates')).toMatchObject({ level: 'neutral', detail: 'No certificate capacity' })
    expect(one(health(facts({ photos: photos(100, 100) })), 'media')).toMatchObject({ level: 'red', target: { kind: 'link' } })
    expect(one(health(facts({ photos: null })), 'media')).toMatchObject({ level: 'neutral', detail: 'Unavailable' })
    expect(one(health(facts({ photos: photos(0, 0) })), 'media').detail).toBe('No photo capacity')
  })
})

// ─── Event isolation ────────────────────────────────────────────────────────────

describe('event isolation', () => {
  it('a ledger owned by another organizer contributes nothing to any card, feature or health state', () => {
    const f = facts({ ledger: { status: 'not_owned' } })
    const s = buildServices(f)
    for (const k of ['whatsapp', 'certificates', 'media'] as const) {
      expect(s.find(x => x.key === k)).toMatchObject({ state: 'unavailable', allocated: null, consumed: null })
    }
    const features = buildFeatures(f, s)
    for (const k of ['whatsappNotifications', 'certificates', 'photoUploads']) expect(features.find(x => x.key === k)!.state).toBe('not_available')
  })
})
