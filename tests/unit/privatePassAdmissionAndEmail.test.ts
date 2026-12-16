// RD-PASS-ACCESS G-3 (public admission messaging) and G-5 (the organizer's Private-pass link email):
// the pure decisions. The idempotency / concurrency / delivery behaviour is proven on real Firestore in
// tests/emulator/privatePassLink.emu.test.ts.

import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'

vi.mock('@/lib/firebase/admin', () => ({ adminDb: {}, adminAuth: {} }))
vi.mock('@/lib/registrations/gate', () => ({ checkRegistrationGate: async () => ({ allowed: true }) }))
vi.mock('@/lib/email/appUrl', () => ({ emailUrl: (p: string) => `https://app.example.test${p}`, getEmailAppUrl: () => 'https://app.example.test' }))
vi.mock('@/lib/notifications/outbox', () => ({ stageOutboxMessage: () => undefined, deliverOutboxMessage: async () => 'sent' }))

import { resolveAdmissionState } from '@/components/event-templates/custom/admissionModel'
import { decidePrivatePassLink, privatePassLinkMessage, privatePassOutboxId } from '@/lib/notifications/privatePassLink'
import type { PassPublic } from '@/components/event-templates/types'

const src = (p: string) => readFileSync(join(process.cwd(), p), 'utf8')
const base = { slug: 'ev', availability: {}, registrationOpen: true, regClosedMessage: '' }
const p = (over: Partial<PassPublic>): PassPublic => ({ id: 'a', name: 'A', description: '', price: 100, quantity: 10, unlimited: false, showRemainingSeats: false, status: 'active', ...over } as PassPublic)

describe('G-3 · public admission states', () => {
  it('public passes on sale → open (Get tickets), whatever hidden passes exist', () => {
    const s = resolveAdmissionState({ ...base, passes: [p({})], hiddenPasses: { linkOnly: true, inviteOnly: true } })
    expect(s.kind).toBe('open')
  })
  it('no public pass, Private passes on sale → "by direct link" (not "opens soon")', () => {
    expect(resolveAdmissionState({ ...base, passes: [], hiddenPasses: { linkOnly: true, inviteOnly: false } }).kind).toBe('link_only')
  })
  it('no public pass, only Invite Only on sale → "by invitation"', () => {
    expect(resolveAdmissionState({ ...base, passes: [], hiddenPasses: { linkOnly: false, inviteOnly: true } }).kind).toBe('invite_only')
  })
  it('no passes at all → the existing "opens soon" message', () => {
    expect(resolveAdmissionState({ ...base, passes: [] }).kind).toBe('soon')
    expect(resolveAdmissionState({ ...base, passes: [], hiddenPasses: { linkOnly: false, inviteOnly: false } }).kind).toBe('soon')
  })
  it('every public pass sold out and hidden-when-sold-out → sold out (not "opens soon")', () => {
    const s = resolveAdmissionState({ ...base, passes: [p({ hideWhenSoldOut: true })], availability: { a: { status: 'sold_out' } as never } })
    expect(s.kind).toBe('soldout')
  })
  it('public passes scheduled to open later → opens with the date', () => {
    const s = resolveAdmissionState({ ...base, passes: [p({ saleState: 'scheduled', salesStartDate: '2027-01-05' })] })
    expect(s).toEqual({ kind: 'opens', opensOn: '2027-01-05' })
  })
  it('event registration closed wins over everything', () => {
    expect(resolveAdmissionState({ ...base, registrationOpen: false, passes: [], hiddenPasses: { linkOnly: true, inviteOnly: true } }).kind).toBe('closed')
  })
  it('the page data carries booleans only — never hidden names, prices or ids', () => {
    const s = src('lib/events/eventPageProps.ts')
    expect(s).toMatch(/linkOnly:\s+hiddenOnSale\.some\(/)
    expect(s).toMatch(/inviteOnly:\s+hiddenOnSale\.some\(/)
    // RD-REGLINK-01 — the wording now lives in ONE place (passAccess) shared with the register page.
    const a = src('components/event-templates/custom/CustomAdmission.tsx')
    expect(a).toContain('HIDDEN_PASS_NOTICES.link_only.title')
    expect(a).toContain('HIDDEN_PASS_NOTICES.invite_only.title')
    const copy = src('lib/passes/passAccess.ts')
    expect(copy).toContain("title: 'Registration is by direct link'")
    expect(copy).toContain("title: 'Registration is by invitation'")
  })
})

describe('G-5 · Private-pass link email — the decision', () => {
  const live = { lifecycleStatus: 'published', pricing: { registrationOpenDate: '2027-02-01' } }
  const priv = { id: 'p1', name: 'Partner', status: 'active', visibility: 'private', salesStartDate: '2027-01-10' }
  it('an eligible Private pass on a live event sends', () => {
    expect(decidePrivatePassLink(live, priv, { allowed: true })).toEqual({ action: 'send', opensOn: null })
  })
  it('not open yet still sends, naming when it opens (never claims it is open now)', () => {
    expect(decidePrivatePassLink(live, priv, { allowed: false, reason: 'PASS_SALES_NOT_OPEN' })).toEqual({ action: 'send', opensOn: '2027-01-10' })
    expect(decidePrivatePassLink(live, priv, { allowed: false, reason: 'REGISTRATION_NOT_OPEN' })).toEqual({ action: 'send', opensOn: '2027-02-01' })
  })
  it('temporarily unavailable (sold out, ended, licence, waitlist) sends nothing and keeps the ledger', () => {
    for (const reason of ['PASS_CAPACITY_FULL', 'EVENT_CAPACITY_FULL', 'PASS_SALES_ENDED', 'REGISTRATION_CLOSED', 'LICENCE_INACTIVE', 'WAITLIST_AVAILABLE', 'EVENT_UNAVAILABLE']) {
      expect(decidePrivatePassLink(live, priv, { allowed: false, reason }), reason).toEqual({ action: 'none' })
    }
  })
  it('no longer a Private pass on a live event → reset (a later re-activation emails again)', () => {
    expect(decidePrivatePassLink(live, { ...priv, visibility: 'public' }, { allowed: true })).toEqual({ action: 'reset' })
    expect(decidePrivatePassLink(live, { ...priv, visibility: 'invite_only' }, { allowed: true })).toEqual({ action: 'reset' })
    expect(decidePrivatePassLink(live, { ...priv, status: 'inactive' }, { allowed: true })).toEqual({ action: 'reset' })
    expect(decidePrivatePassLink(live, null, null)).toEqual({ action: 'reset' })
  })
  it('an event that is merely not live sends nothing and KEEPS the ledger (close + reopen never re-sends)', () => {
    expect(decidePrivatePassLink({ ...live, lifecycleStatus: 'registration_closed' }, priv, null)).toEqual({ action: 'none' })
    expect(decidePrivatePassLink({ ...live, lifecycleStatus: 'pending_review' }, priv, null)).toEqual({ action: 'none' })
  })
})

describe('G-5 · Private-pass link email — the message', () => {
  const m = privatePassLinkMessage({ slug: 'city-run', passId: 'pass_scozan73', episode: 1, organizerUid: 'org-1', eventName: 'City Run', passName: 'Partner Pass', opensOn: null })
  it('goes to the ORGANIZER of the event (server-side uid), never an attendee or a request value', () => {
    expect(m.audience).toEqual({ kind: 'organizer', organizerUid: 'org-1' })
  })
  it('carries the canonical direct link built from the slug and the exact pass id', () => {
    expect(m.path).toBe('/events/city-run/register?passId=pass_scozan73')
    expect(m.facts).toContainEqual({ label: 'Registration link', value: 'https://app.example.test/events/city-run/register?passId=pass_scozan73' })
  })
  it('names the event and the pass, explains Private and how to share', () => {
    expect(m.facts).toContainEqual({ label: 'Event', value: 'City Run' })
    expect(m.facts).toContainEqual({ label: 'Pass', value: 'Partner Pass' })
    expect(m.intro).toMatch(/Private pass/)
    expect(m.intro).toMatch(/not listed on your public event page/)
    expect(m.intro).toMatch(/Share the link only with the people you want to register/)
  })
  it('a not-yet-open pass says when registration opens', () => {
    const s = privatePassLinkMessage({ slug: 'e', passId: 'p', episode: 1, organizerUid: 'o', eventName: 'E', passName: 'P', opensOn: '2027-01-10' })
    expect(s.intro).toMatch(/opens on 2027-01-10/)
    expect(s.facts).toContainEqual({ label: 'Registration opens', value: '2027-01-10' })
  })
  it('ids are deterministic per (event, pass, activation)', () => {
    expect(m.id).toBe(privatePassOutboxId('city-run', 'pass_scozan73', 1))
    expect(privatePassOutboxId('city-run', 'pass_scozan73', 2)).not.toBe(m.id)
  })
  it('the trigger routes schedule the sync only after their own success', () => {
    expect(src('app/api/events/publish/route.ts')).toContain("if (terminalStatus === 'published') schedulePrivatePassLinkSync(slug)")
    expect(src('app/api/admin/events/[slug]/review/route.ts')).toContain('schedulePrivatePassLinkSync(slug)')
    const st = src('app/api/organizer/events/[eventId]/status/route.ts')
    expect(st).toContain("if (result.success && action === 'reopen_registrations') {")
    expect(st).toContain('m.schedulePrivatePassLinkSyncForDraft(uid, eventId)')
    expect(src('app/api/organizer/events/[eventId]/restore/route.ts')).toContain('m.schedulePrivatePassLinkSyncForDraft(uid, eventId)')
    expect(src('app/api/organizer/events/[eventId]/save-changes/route.ts')).toContain('schedulePrivatePassLinkSync(slug)')
    expect(src('firestore.rules')).toContain('match /privatePassLinkNotices/{docId} { allow read, write: if false; }')
  })
})
