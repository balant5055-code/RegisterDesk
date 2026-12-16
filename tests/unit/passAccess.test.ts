// RD-PASS-ACCESS — the ONE rule for who may see a pass and who may register for it.
// Pure helpers (lib/passes/passAccess) + source pins proving every server path enforces them.

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'
import {
  passVisibilityMode, isPassActive, isPubliclyListedPass, isHiddenPass, checkPassInvite,
  passInviteConfigured, passInviteCodeProblem, registrationPagePasses, PASS_INVITE_MESSAGES,
} from '@/lib/passes/passAccess'

const src = (p: string) => readFileSync(join(process.cwd(), p), 'utf8')

const pub  = { id: 'pub',  name: 'General', status: 'active', visibility: 'public' }
const priv = { id: 'priv', name: 'Partner', status: 'active', visibility: 'private' }
const inv  = { id: 'inv',  name: 'VIP',     status: 'active', visibility: 'invite_only', inviteCode: 'VIPGUEST26' }
const invNoCode = { id: 'inv2', name: 'VIP 2', status: 'active', visibility: 'invite_only' }
const off  = { id: 'off',  name: 'Old',     status: 'inactive', visibility: 'public' }
const noStatus = { id: 'ns', name: 'Legacy', visibility: 'public' }

describe('visibility and listing', () => {
  it('only private / invite_only are hidden; anything else is public (the event page rule)', () => {
    expect(passVisibilityMode(pub)).toBe('public')
    expect(passVisibilityMode(priv)).toBe('private')
    expect(passVisibilityMode(inv)).toBe('invite_only')
    expect(passVisibilityMode({ visibility: 'weird' })).toBe('public')
    expect(passVisibilityMode(null)).toBe('public')
  })
  it('G-4 — only an explicit inactive status switches a pass off (a pass with no status is active)', () => {
    expect(isPassActive(noStatus)).toBe(true)
    expect(isPassActive(off)).toBe(false)
    expect(isPassActive(null)).toBe(false)
  })
  it('publicly listed = active + named + public', () => {
    expect([pub, priv, inv, off, noStatus, { ...pub, name: '  ' }].map(isPubliclyListedPass))
      .toEqual([true, false, false, false, true, false])
    expect([pub, priv, inv, off].map(isHiddenPass)).toEqual([false, true, true, false])
  })
})

describe('S-1 · registration page passes', () => {
  const all = [pub, priv, inv, invNoCode, off, noStatus]
  it('no link → only publicly listed passes (no Private / Invite Only / inactive)', () => {
    expect(registrationPagePasses(all, null).map(p => p.id)).toEqual(['pub', 'ns'])
  })
  it('a Private link adds exactly THAT pass — never the other hidden ones', () => {
    expect(registrationPagePasses(all, 'priv').map(p => p.id)).toEqual(['pub', 'priv', 'ns'])
  })
  it('an Invite Only link adds exactly that pass', () => {
    expect(registrationPagePasses(all, 'inv').map(p => p.id)).toEqual(['pub', 'inv', 'ns'])
  })
  it('a link to an inactive or unknown pass adds nothing', () => {
    expect(registrationPagePasses(all, 'off').map(p => p.id)).toEqual(['pub', 'ns'])
    expect(registrationPagePasses(all, 'nope').map(p => p.id)).toEqual(['pub', 'ns'])
  })
})

describe('S-2 · per-pass invite authorization', () => {
  it('public and private passes need no pass code', () => {
    expect(checkPassInvite(pub, '')).toEqual({ ok: true })
    expect(checkPassInvite(priv, undefined)).toEqual({ ok: true })
  })
  it('invite only: the pass id alone never grants access', () => {
    expect(checkPassInvite(inv, '')).toMatchObject({ ok: false, reason: 'PASS_INVITE_REQUIRED' })
    expect(checkPassInvite(inv, undefined)).toMatchObject({ ok: false, reason: 'PASS_INVITE_REQUIRED' })
  })
  it('invite only: a wrong code is refused; the right one (any case, trimmed) is accepted', () => {
    expect(checkPassInvite(inv, 'VIPGUEST27')).toMatchObject({ ok: false, reason: 'PASS_INVITE_INVALID' })
    expect(checkPassInvite(inv, 'VIPGUEST2')).toMatchObject({ ok: false, reason: 'PASS_INVITE_INVALID' })
    expect(checkPassInvite(inv, '  vipguest26 ')).toEqual({ ok: true })
  })
  it('invite only with NO code configured fails closed — even for an empty or guessed code', () => {
    for (const code of ['', 'ANYTHING', undefined]) {
      expect(checkPassInvite(invNoCode, code)).toMatchObject({ ok: false, reason: 'PASS_INVITE_NOT_CONFIGURED' })
    }
    expect(checkPassInvite({ ...inv, inviteCode: 'ab' }, 'ab')).toMatchObject({ ok: false, reason: 'PASS_INVITE_NOT_CONFIGURED' })
  })
  it('code validation for the organizer', () => {
    expect(passInviteCodeProblem('')).toMatch(/Set an invite code/)
    expect(passInviteCodeProblem('ABC')).toMatch(/at least 6/)
    expect(passInviteCodeProblem('BAD CODE')).toMatch(/letters, numbers/)
    expect(passInviteCodeProblem('GOOD-CODE_1')).toBeNull()
    expect(passInviteConfigured(inv)).toBe(true)
    expect(passInviteConfigured(invNoCode)).toBe(false)
  })
  it('refusal messages never echo the configured code', () => {
    for (const m of Object.values(PASS_INVITE_MESSAGES)) expect(m).not.toContain('VIPGUEST26')
    const r = checkPassInvite(inv, 'WRONGCODE')
    expect(JSON.stringify(r)).not.toContain('VIPGUEST26')
  })
})

describe('server enforcement is wired on every public registration path (source pins)', () => {
  it('submit (free) checks the pass invite after the event invite code', () => {
    const s = src('app/api/registrations/submit/route.ts')
    expect(s).toContain('checkPassInvite(pass, passInviteCode)')
    expect(s.indexOf('validateInviteCode(event, ')).toBeGreaterThan(-1)
    expect(s.indexOf('validateInviteCode(event, ')).toBeLessThan(s.indexOf('checkPassInvite(pass, passInviteCode)'))
  })
  it('create-order (paid) checks before any payment order exists and stores the code on the intent', () => {
    const s = src('app/api/registrations/create-order/route.ts')
    expect(s).toContain('checkPassInvite(pass, passInviteCode)')
    expect(s.indexOf('checkPassInvite(pass, passInviteCode)')).toBeLessThan(s.indexOf('provider.createOrder') === -1 ? Infinity : s.indexOf('provider.createOrder'))
    expect(s).toContain('passInviteCode: passInviteCode.trim()')
  })
  it('payment settlement re-checks against the LIVE pass and holds the payment for review', () => {
    const s = src('lib/payments/settleCapturedRegistration.ts')
    expect(s).toContain("checkPassInvite(livePass, intentData.passInviteCode ?? '')")
    expect(s).toContain("throw new InviteCodeError('INVITE_CODE_INVALID')")
  })
  it('waitlist join refuses an Invite Only pass without its code', () => {
    expect(src('app/api/waitlist/join/route.ts')).toContain('checkPassInvite(pass, body.passInviteCode)')
  })
  it('the register page builds its pass list from registrationPagePasses and fails closed for an unconfigured invite pass', () => {
    const s = src('app/events/[slug]/register/page.tsx')
    expect(s).toContain('registrationPagePasses(raw, selectedPassId)')
    expect(s).not.toContain(".filter(p => p.status === 'active')")
    expect(s).toContain('reason="PASS_INVITE_NOT_CONFIGURED"')
    expect(s).not.toMatch(/inviteCode:\s*p\.inviteCode/)
  })
  it('the code is never carried to public payloads', () => {
    expect(src('lib/events/eventPageProps.ts')).toContain('rawPasses.filter(isPubliclyListedPass)')
    // publicPass() is an allow-list and does not include inviteCode.
    const pp = src('lib/events/eventPageProps.ts')
    const allow = pp.slice(pp.indexOf('export function publicPass'), pp.indexOf('export function publicPass') + 1500)
    expect(allow).not.toContain('inviteCode')
    // the organizer API exposes a boolean only
    const org = src('app/api/organizer/events/[eventId]/route.ts')
    expect(org).toContain('inviteCodeSet: passInviteConfigured(pass)')
    expect(org).not.toMatch(/inviteCode:\s*str\(pass\.inviteCode\)/)
  })
  it('S-3 — discovery prices use publicly listed passes only', () => {
    const s = src('lib/firebase/firestore/publicEvents.ts')
    expect(s.match(/\.filter\(isPubliclyListedPass\)/g)?.length).toBe(2)
    expect(s).not.toContain(".filter(p => p.status !== 'inactive' && p.name)")
  })
})

describe('S-3 · a paid event whose passes are all hidden never reads as "Free"', () => {
  it('priceLabel says "Private pricing" (no hidden price), and free events / public prices are unchanged', async () => {
    const { priceLabel } = await import('@/components/discovery/lib/format')
    const card = (o: Record<string, unknown>) => ({ isFreeEvent: false, minPrice: 0, ...o }) as never
    expect(priceLabel(card({ priceOnRequest: true }))).toEqual({ text: 'Private pricing', free: false })
    expect(priceLabel(card({ isFreeEvent: true, priceOnRequest: true }))).toEqual({ text: 'Free', free: true })
    expect(priceLabel(card({ minPrice: 0 }))).toEqual({ text: 'Free', free: true })
    expect(priceLabel(card({ minPrice: 499 })).text).toBe('₹499')
  })
  it('the discovery card and the Free filter both use the hidden-only rule', () => {
    const s = src('lib/firebase/firestore/publicEvents.ts')
    expect(s).toContain("...(hiddenOnlyPaid(pricing, isFreeEvent) ? { priceOnRequest: true } : {})")
    expect(s).toContain('(minPriceOf(pricing, isFree) === 0 && !hiddenOnlyPaid(pricing, isFree))')
  })
})
