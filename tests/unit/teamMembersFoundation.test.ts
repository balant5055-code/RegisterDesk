// Team Registration 2.0 · Phase 1 — pure rules and source pins for the member data foundation.
// Behaviour against Firestore: tests/emulator/teamMembersFoundation.emu.test.ts.

import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

vi.mock('@/lib/firebase/admin', () => ({ adminDb: { collection: () => ({ doc: () => ({}) }) }, adminAuth: {} }))
const flags = vi.hoisted(() => ({ mode: 'default' as 'default' | 'on' | 'throw' }))
vi.mock('@/lib/config/resolveFeatureFlags', async () => {
  const { BUSINESS_CONFIG_DEFAULTS } = await import('@/lib/config/businessConfig')
  return {
    getFeatureFlags: async () => {
      if (flags.mode === 'throw') throw new Error('unreadable')
      return { ...BUSINESS_CONFIG_DEFAULTS.featureFlags, ...(flags.mode === 'on' ? { teamMembersV2: true } : {}) }
    },
  }
})

import {
  planTeamMembers, memberDocId, memberModelBookingFields, leaderClaimFields, isTeamMembersV2Enabled,
} from '@/lib/registrations/teamMembers'
import { FEATURE_FLAG_KEYS, BUSINESS_CONFIG_DEFAULTS, resolveSection } from '@/lib/config/businessConfig'
import { TicketCodeCollisionError } from '@/lib/registrations/ticketCode'
import { buildDeletionManifest } from '@/lib/events/eventDeletion'

const src = (p: string) => readFileSync(join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')
const seq = (codes: string[]) => () => codes.shift() ?? 'RD-EXHAUSTED'
const base = {
  registrationId: 'reg123', eventSlug: 'relay-ev', organizerUid: 'org1', passId: 'p1', passName: 'Relay',
  leaderTicketCode: 'RD-LEAD0001', attendee: { name: 'Asha K', email: 'asha@example.in', phone: '+91 90000 00001' },
  team: { name: 'Rockets', members: [{ name: 'Bala' }, { name: 'Chen', email: 'Chen@X.test' }, { name: 'José' }], size: 4, captainIndex: 1 },
}

describe('member identity', () => {
  it('ids are deterministic {registrationId}_m{n}, m1 the lead, and never accept a bad position', () => {
    expect(memberDocId('reg123', 1)).toBe('reg123_m1')
    expect(memberDocId('reg123', 12)).toBe('reg123_m12')
    for (const bad of [0, -1, 1.5]) expect(() => memberDocId('reg123', bad)).toThrow()
    expect(() => memberDocId('', 1)).toThrow()
  })
  it('the same booking always plans the same ids (a retried settlement writes the same documents)', () => {
    const a = planTeamMembers({ ...base, generateCode: seq(['RD-A2', 'RD-A3', 'RD-A4']) })
    const b = planTeamMembers({ ...base, generateCode: seq(['RD-B2', 'RD-B3', 'RD-B4']) })
    expect(a.members.map(m => m.memberId)).toEqual(['reg123_m1', 'reg123_m2', 'reg123_m3', 'reg123_m4'])
    expect(b.members.map(m => m.memberId)).toEqual(a.members.map(m => m.memberId))
  })
})

describe('member ticket codes', () => {
  it('m1 ADOPTS the booking’s code; m2..mN get new, distinct codes with the unchanged QR format', () => {
    const p = planTeamMembers({ ...base, generateCode: seq(['RD-M2', 'RD-M3', 'RD-M4']) })
    expect(p.members.map(m => m.ticketCode)).toEqual(['RD-LEAD0001', 'RD-M2', 'RD-M3', 'RD-M4'])
    for (const m of p.members) expect(m.qrValue).toMatch(new RegExp(`^RD:relay-ev:reg123:${m.ticketCode}`))
  })
  it('a generator that repeats a code inside the booking is skipped, never duplicated', () => {
    const p = planTeamMembers({ ...base, generateCode: seq(['RD-LEAD0001', 'RD-X', 'RD-X', 'RD-Y', 'RD-Z']) })
    expect(new Set(p.members.map(m => m.ticketCode)).size).toBe(4)
    expect(p.members.map(m => m.ticketCode)).toEqual(['RD-LEAD0001', 'RD-X', 'RD-Y', 'RD-Z'])
  })
  it('a generator that cannot produce a distinct code is a COLLISION (the callers’ retry loop takes over)', () => {
    expect(() => planTeamMembers({ ...base, generateCode: () => 'RD-LEAD0001' })).toThrow(TicketCodeCollisionError)
  })
})

describe('member documents', () => {
  const p = planTeamMembers({ ...base, generateCode: seq(['RD-M2', 'RD-M3', 'RD-M4']) })
  it('carry identity, team, ownership and pass — and NO money or payment field', () => {
    for (const m of p.members) {
      expect(m).toMatchObject({ registrationId: 'reg123', organizerUid: 'org1', eventSlug: 'relay-ev', passId: 'p1', teamName: 'Rockets',
        teamNameLower: 'rockets', teamSize: 4, status: 'active', schemaVersion: 1 })
      for (const k of Object.keys(m)) expect(k).not.toMatch(/amount|paise|payment|refund|price|fee/i)
    }
  })
  it('start NOT checked in (no invented attendance) and mark the named captain', () => {
    expect(p.members.every(m => m.checkin.state === 'not_checked_in')).toBe(true)
    expect(p.members.map(m => m.isCaptain)).toEqual([false, true, false, false])
  })
  it('normalise with the SAME functions the registrations search uses, and omit absent contact details', () => {
    expect(p.members[0]).toMatchObject({ email: 'asha@example.in', phoneNormalized: '919000000001', nameLower: 'asha k' })
    expect(p.members[2]).toMatchObject({ email: 'chen@x.test' })
    expect(p.members[3].nameLower).toBe('jose')
    expect(p.members[1]).not.toHaveProperty('email')
    expect(p.members[1]).not.toHaveProperty('phoneNormalized')
    for (const m of p.members) expect(Object.values(m)).not.toContain(undefined)
  })
  it('the booking gains only additive marker fields; the lead’s claim gains its member id', () => {
    expect(memberModelBookingFields(p)).toEqual({ memberModel: 'v2', headcount: 4, memberIds: ['reg123_m1', 'reg123_m2', 'reg123_m3', 'reg123_m4'] })
    expect(leaderClaimFields(p)).toEqual({ memberId: 'reg123_m1' })
  })
})

describe('feature switch', () => {
  it('teamMembersV2 is a registered platform flag that defaults OFF', () => {
    expect(FEATURE_FLAG_KEYS).toContain('teamMembersV2')
    expect(BUSINESS_CONFIG_DEFAULTS.featureFlags.teamMembersV2).toBe(false)
  })
  it('a stored config written before the flag existed still resolves (to OFF) and keeps every other flag', () => {
    const stored = { ...BUSINESS_CONFIG_DEFAULTS.featureFlags, coupons: false } as Record<string, boolean>
    delete stored.teamMembersV2
    const resolved = resolveSection('featureFlags', { featureFlags: stored } as never)
    expect(resolved.teamMembersV2).toBe(false)
    expect(resolved.coupons).toBe(false)        // the stored value survived — the section was not discarded
  })
  it('resolution is fail-closed: unreadable config means OFF', async () => {
    flags.mode = 'default'; expect(await isTeamMembersV2Enabled()).toBe(false)
    flags.mode = 'on';      expect(await isTeamMembersV2Enabled()).toBe(true)
    flags.mode = 'throw';   expect(await isTeamMembersV2Enabled()).toBe(false)
    flags.mode = 'default'
  })
  it('is NOT exposed on the Business Configuration screen in Phase 1', () => {
    expect(src('app/(admin)/admin/business-configuration/fields.ts')).not.toContain('teamMembersV2')
  })
})

describe('source pins · both write paths, one helper, inside the booking transaction', () => {
  const writers: Array<[string, string, string]> = [
    ['lib/firebase/firestore/registrations.ts', 'export async function createRegistration(', '// Organizer webhook'],
    ['lib/payments/settleCapturedRegistration.ts', 'export async function settleCapturedRegistration(', 'if (alreadySettled) {'],
  ]
  for (const [file, start, end] of writers) {
    const s = src(file)
    const fn = s.slice(s.indexOf(start), s.indexOf(end, s.indexOf(start)))
    it(`${file}: the flag gates it; codes are checked in the READ phase and members staged in the SAME transaction`, () => {
      // Phase 9 — the flag is read once (it also decides whether the capacity method is in effect).
      expect(fn).toMatch(/const teamsOn = await isTeamMembersV2Enabled\(\)\n\s+const withMembers = !!(input|intent)\.team && teamsOn/)
      const txn = fn.slice(fn.indexOf('runTransaction'))
      const read = txn.indexOf('await assertMemberCodesUnclaimed(txn, memberPlan)')
      const firstWrite = txn.search(/txn\.(set|update|create)\(/)
      expect(read).toBeGreaterThan(0)
      expect(read).toBeLessThan(firstWrite)
      expect(txn).toContain('if (memberPlan) stageTeamMembers(txn, memberPlan)')
      expect(txn).toContain('...(memberPlan ? leaderClaimFields(memberPlan) : {})')
      expect(txn).toContain('...(memberPlan ? memberModelBookingFields(memberPlan) : {})')
    })
  }
  it('members are CREATED, never set (a duplicate fails the transaction rather than overwriting)', () => {
    const m = src('lib/registrations/teamMembers.ts')
    const fn = m.slice(m.indexOf('export function stageTeamMembers'), m.indexOf('// ─── Guarded server read'))
    expect(fn).toContain('txn.create(adminDb.collection(REGISTRATION_MEMBERS_COLLECTION).doc(m.memberId)')
    expect(fn).not.toContain('txn.set(')
  })
  it('every paid settlement path reaches the members through settleCapturedRegistration', () => {
    for (const f of ['app/api/registrations/verify-payment/route.ts', 'app/api/webhooks/razorpay/route.ts', 'app/api/webhooks/cashfree/route.ts',
      'lib/payments/recoverOrphanedCapture.ts', 'lib/payments/registrationReconciliation.ts']) {
      expect(src(f), f).toContain('settleCapturedRegistration(')
    }
  })
  it('no per-member price and no pricing unit (Phase 9 prices a team at the pass price × its participants)', () => {
    for (const f of ['lib/firebase/firestore/registrations.ts', 'lib/payments/settleCapturedRegistration.ts', 'lib/registrations/teamMembers.ts']) {
      expect(src(f), f).not.toMatch(/pricingUnit|unitAmountPaise/)
    }
    // The member records never carry money.
    expect(src('lib/registrations/teamMembers.ts')).not.toMatch(/capacityUnit|teamExtraCount/)
  })
})

describe('platform plumbing', () => {
  it('Firestore rules deny clients the member collection', () => {
    expect(src('firestore.rules')).toMatch(/match \/registrationMembers\/\{docId\} \{\n\s+allow read, write: if false;/)
  })
  it('permanent event deletion removes the event’s member documents with its registrations', () => {
    const steps = buildDeletionManifest({ eventSlug: 'ev', eventId: 'd', organizerUid: 'o' } as never)
    expect(steps).toContainEqual({ kind: 'query', label: 'registrationMembers', collection: 'registrationMembers', field: 'eventSlug', value: 'ev' })
  })
  it('the indexes the next phases query are DECLARED in the manifest (deployment is a release step)', () => {
    const idx = JSON.parse(src('firestore.indexes.json')) as { indexes: { collectionGroup: string; fields: { fieldPath: string }[] }[] }
    const have = idx.indexes.filter(i => i.collectionGroup === 'registrationMembers').map(i => i.fields.map(f => f.fieldPath).join('+'))
    for (const want of ['organizerUid+eventSlug+nameLower', 'organizerUid+eventSlug+email', 'organizerUid+eventSlug+phoneNormalized',
      'organizerUid+eventSlug+teamNameLower', 'organizerUid+eventSlug+checkin.state', 'registrationId+memberIndex']) {
      expect(have, want).toContain(want)
    }
  })
})
