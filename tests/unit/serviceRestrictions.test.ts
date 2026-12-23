// RD-E360-P5 — the restriction model (pure), the engine's email check, and a coverage lock: every place that sends an
// event's email or WhatsApp must check the restriction, so a new sender cannot silently get around it.

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

const h = vi.hoisted(() => ({ controls: {} as Record<string, unknown>, down: false, reads: 0, sent: 0 }))
vi.mock('@/lib/firebase/admin', () => ({
  adminDb: { collection: (c: string) => ({ doc: (id: string) => ({ get: async () => {
    if (c !== 'eventAdminControls') return { exists: false, data: () => undefined }
    h.reads++
    if (h.down) throw new Error('firestore down')
    return { exists: id in h.controls, data: () => h.controls[id] }
  } }) }) },
  adminAuth: {},
}))
vi.mock('@/lib/communications/resolveCommunicationConfig', () => ({ getCommunicationConfig: async () => ({ email: { enabled: true } }) }))
vi.mock('@/lib/email', async orig => {
  const provider = new Proxy({}, { get: (_t, k) => (k === 'then' || typeof k === 'symbol' || k === 'setDefaultReplyTo' ? undefined : async () => { h.sent++; return { success: true } }) })
  return { ...(await orig<typeof import('@/lib/email')>()), getEmailProvider: () => provider }
})

const R = await import('@/lib/events/serviceRestrictions')
const gate = await import('@/lib/events/serviceRestrictionGate')
const { notificationEngine, NotificationType } = await import('@/lib/notifications')

beforeEach(() => { h.controls = {}; h.down = false; h.reads = 0; h.sent = 0 })

describe('the model', () => {
  it('nothing recorded, or malformed, means not restricted; only a stored `true` restricts', () => {
    for (const bad of [undefined, null, 'x', [], { serviceRestrictions: null }, { serviceRestrictions: { whatsapp: 'yes' } }, { serviceRestrictions: { whatsapp: { restricted: 'true' } } }]) {
      expect(R.serviceRestrictionsFrom(bad).every(r => !r.restricted)).toBe(true)
    }
  })

  it('each service is its own switch', () => {
    for (const s of R.RESTRICTABLE_SERVICES) {
      const on = R.serviceRestrictionsFrom({ serviceRestrictions: { [s]: { restricted: true, reason: 'r', updatedBy: 'sa' } }, couponsDisabled: true })
      expect(on.filter(r => r.restricted).map(r => r.service)).toEqual([s])
    }
    expect(R.RESTRICTABLE_SERVICES.map(String).sort()).toEqual(['certificates', 'email', 'media', 'registrations', 'whatsapp'])
    expect(R.isRestrictableService('payments')).toBe(false)
  })

  it('the wording never reads like an exhausted allowance or a provider failure', () => {
    for (const m of Object.values(R.SERVICE_RESTRICTED_MESSAGE)) {
      expect(m).toMatch(/RegisterDesk/)
      expect(m).not.toMatch(/capacity|allowance|limit|failed|provider|quota/i)
    }
  })
})

describe('email: the engine refuses before the provider', () => {
  const send = (eventSlug?: string, type: 'CUSTOM_EMAIL' | 'SUPPORT_REPLY' = 'CUSTOM_EMAIL') =>
    notificationEngine.send(NotificationType.CUSTOM_EMAIL, { to: 'a@rd.test', subject: 's', html: '<p>x</p>', type } as never, 'ses', eventSlug ? { eventSlug } : undefined)

  it('restricted ⇒ restricted:true and no provider call; another event, another service and event-less mail are untouched', async () => {
    h.controls = { 'ev-a': { serviceRestrictions: { email: { restricted: true } } }, 'ev-b': { serviceRestrictions: { whatsapp: { restricted: true } } } }
    expect(await send('ev-a')).toEqual({ success: false, error: R.SERVICE_RESTRICTED_MESSAGE.email, restricted: true })
    expect(h.sent).toBe(0)
    expect(await send('ev-b')).toMatchObject({ success: true })
    const before = h.reads
    expect(await send()).toMatchObject({ success: true })
    expect([h.sent, h.reads]).toEqual([2, before])
  })

  it('unreadable controls ⇒ not sent, and not called a restriction', async () => {
    h.down = true
    const r = await send('ev-c')
    expect(r).toMatchObject({ success: false, error: 'event controls could not be read' })
    expect(r).not.toHaveProperty('restricted')
    expect(h.sent).toBe(0)
  })

  it('bulk mail re-reads at most every 10 seconds per event; a failed read is never cached', async () => {
    const t = 1_000_000
    h.down = true
    await expect(gate.isEmailRestrictedForBulk('ev-d', t)).rejects.toThrow()
    h.down = false; h.reads = 0
    expect(await gate.isEmailRestrictedForBulk('ev-d', t)).toBe(false)
    h.controls = { 'ev-d': { serviceRestrictions: { email: { restricted: true } } } }
    expect(await gate.isEmailRestrictedForBulk('ev-d', t + 9_999)).toBe(false)
    expect(h.reads).toBe(1)
    expect(await gate.isEmailRestrictedForBulk('ev-d', t + 10_000)).toBe(true)
  })

  it('an attendee message stopped this way is settled as skipped, not retried', () => {
    expect(readFileSync('lib/notifications/attendeeDelivery.ts', 'utf8')).toMatch(/outcome\.error === SERVICE_RESTRICTED_MESSAGE\.email\s*\?\s*\{ kind: 'skip', reason: restrictedSkipReason\('email'\) \}/)
  })
})

describe('coverage: every sender checks', () => {
  const files = (dir: string): string[] => readdirSync(dir).flatMap(n => {
    const p = join(dir, n)
    return statSync(p).isDirectory() ? (n === 'tests' || n === 'node_modules' ? [] : files(p)) : /\.tsx?$/.test(n) && !/\.test\./.test(n) ? [p.replace(/\\/g, '/')] : []
  })
  const all = ['lib', 'app', 'features'].flatMap(files).map(f => [f, readFileSync(f, 'utf8')] as const)

  it('email: every file that resolves an EVENT provider names the event when it sends', () => {
    const EXEMPT: Record<string, string> = {
      'lib/email/resolveEventProvider.ts': 'the resolver itself',
      'lib/notifications/engine.ts': 'the check itself (mentioned in comments)',
      'lib/broadcasts/send.ts': 'resolves the provider for the job; lib/broadcasts/emailJob sends',
      'app/api/organizer/broadcasts/test/route.ts': 'a test message to the operator’s own address',
      'lib/certificates/deliveryJob.ts': 'only says whether email can be used; lib/certificates/email sends',
      'lib/email-recovery/server.ts': 'only says whether the SES suppression list applies; the outbox delivery (sendConfirmationEmail) sends, with the event',
    }
    const users = all.filter(([, s]) => s.includes('resolveEventEmailProvider(')).map(([f]) => f)
    expect(users.length).toBeGreaterThan(15)
    for (const f of users) {
      if (f in EXEMPT) continue
      const s = all.find(([x]) => x === f)![1]
      const sends = (s.match(/\b(?:notificationEngine|engine)\.send\(/g) ?? []).length
      const named = (s.match(/\{ eventSlug\b[^}]*\}/g) ?? []).length
      expect(sends, f).toBeGreaterThan(0)
      expect(named, `${f}: a send without { eventSlug }`).toBeGreaterThanOrEqual(sends)
    }
    for (const f of Object.keys(EXEMPT)) expect(users, f).toContain(f)
  })

  it('WhatsApp: every file that sends a template to an attendee checks, before and right before the send', () => {
    const EXEMPT = ['lib/whatsapp/provider.ts', 'lib/notifications/organizerWhatsApp.ts']   // the provider; the organizer's own alerts
    const users = all.filter(([, s]) => /provider\.sendTemplate\(\w*\{|provider\.sendTemplate\(message\)/.test(s)).map(([f]) => f)
    expect(users.length).toBeGreaterThanOrEqual(6)
    for (const f of users.filter(f => !EXEMPT.includes(f))) {
      const s = all.find(([x]) => x === f)![1]
      const checks = (s.match(/isServiceRestricted\(/g) ?? []).length
      expect(checks, f).toBeGreaterThanOrEqual(f.endsWith('whatsappJob.ts') ? 1 : 2)   // the job is also gated by executionGuard per chunk
    }
  })

  it('registrations, certificates and photos: the check is inside the code that creates the record', () => {
    const has = (f: string, re: RegExp) => expect(all.find(([x]) => x === f)![1], f).toMatch(re)
    has('lib/firebase/firestore/registrations.ts', /isRestrictedIn\(controlsSnap\?\.data\(\), 'registrations'\)/)
    has('lib/payments/settleCapturedRegistration.ts', /isRestrictedIn\(controlsSnap\?\.data\(\), 'registrations'\)/)
    has('lib/registrations/gate.ts', /isRestrictedIn\(controlsSnap\.data\(\), 'registrations'\)/)
    has('lib/certificates/generate.ts', /throw new ServiceRestrictedError\('certificates'\)/)
    has('features/media-studio/services/photoCapacityGate.ts', /isRestrictedIn\(controlsSnap\.data\(\), 'media'\)/)
    has('app/api/organizer/media-studio/uploads/complete/route.ts', /isServiceRestricted\(gallery\.eventSlug, 'media'\)/)
  })

  it('only the Super Admin route writes a restriction, and no organizer, staff or attendee code can', () => {
    const writers = all.filter(([, s]) => /setServiceRestriction\(/.test(s)).map(([f]) => f).sort()
    expect(writers).toEqual(['app/api/admin/events/[slug]/service-restrictions/route.ts', 'lib/events/serviceRestrictionsServer.ts'])
    expect(all.filter(([f, s]) => /serviceRestrictions/.test(s) && /app\/api\/(organizer|checkin|registrations|attendee)/.test(f) && !/import .*serviceRestrictions?'/.test(s)).map(([f]) => f)).toEqual([])
    // No rule names the collection and there is no top-level catch-all, so every client read and write is denied.
    const rules = readFileSync('firestore.rules', 'utf8')
    expect(rules).not.toContain('eventAdminControls')
    expect(rules).not.toMatch(/match \/databases\/\{database\}\/documents \{\s*match \/\{\w+=\*\*\}/)
  })
})
