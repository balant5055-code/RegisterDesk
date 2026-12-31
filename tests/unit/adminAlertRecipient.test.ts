// RD-NOTIFY-ADMIN-02 · the admin alert recipient (unit).
//
// Every Super Admin notification is emailed to ONE address, admin@registerdesk.in. From 2026-12-22 it was an address on
// a .com domain RegisterDesk does not own (parked, null MX): every admin alert expired inside SES. These tests pin the
// address, refuse any non-platform domain, require every admin path to go through the central helper, and keep the
// critical-alert dedupe / 6-hour reminder rules unchanged.

import { describe, it, expect, vi } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'

vi.mock('@/lib/firebase/admin', () => ({ adminDb: {}, adminAuth: {} }))
vi.mock('@/lib/config/resolveBrandingConfig', () => ({ getBrandingConfig: async () => ({ platformName: 'RegisterDesk' }) }))

const { ADMIN_ALERT_EMAIL, ADMIN_ALERT_RECIPIENT_KEY, PLATFORM_MAIL_DOMAINS, adminAlertRecipient, isPlatformMailbox, mailDomainOf } =
  await import('@/lib/notifications/adminAlertRecipient')
const { superAdminRecipients, superAdminRecipientSources } = await import('@/lib/notifications/superAdminRecipients')
const { planAlertDelivery, planAlertClear, alertSetIsNew, opsAlertFeedId, ALERT_CLAIM_TTL_MS, ALERT_CLEAR_GRACE_MS } =
  await import('@/lib/operations/alertDelivery')

const ROOT = process.cwd()
const read = (p: string) => readFileSync(resolve(ROOT, p), 'utf8')
const code = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
const walk = (d: string, out: string[] = []): string[] => {
  for (const n of readdirSync(join(ROOT, d))) {
    const p = `${d}/${n}`
    if (statSync(join(ROOT, p)).isDirectory()) { if (n !== 'node_modules' && !n.startsWith('.')) walk(p, out) }
    else if (/\.(ts|tsx)$/.test(n)) out.push(p)
  }
  return out
}
const SOURCE = ['app', 'lib', 'features', 'components', 'config'].flatMap(d => { try { return walk(d) } catch { return [] } })

describe('the admin alert recipient', () => {
  it('is admin@registerdesk.in, on the platform mail domain', () => {
    expect(ADMIN_ALERT_EMAIL).toBe('admin@registerdesk.in')
    expect(PLATFORM_MAIL_DOMAINS).toEqual(['registerdesk.in'])
    expect(isPlatformMailbox(ADMIN_ALERT_EMAIL)).toBe(true)
    expect(adminAlertRecipient()).toBe('admin@registerdesk.in')
    expect(ADMIN_ALERT_RECIPIENT_KEY).toBe('admin')
  })

  it('refuses any address that is not on a platform mail domain (no silent fallback)', () => {
    for (const bad of [
      'admin@registerdesk.com', 'admin@REGISTERDESK.COM', 'admin@evil.in', 'admin@registerdesk.in.evil.com',
      'admin@sub.registerdesk.in', 'a@b@registerdesk.in', 'registerdesk.in', '@registerdesk.in', '', 'admin @registerdesk.in',
    ]) expect(isPlatformMailbox(bad), bad).toBe(false)
    expect(isPlatformMailbox('  Admin@RegisterDesk.in ')).toBe(true)
    expect(mailDomainOf('admin@registerdesk.in')).toBe('registerdesk.in')
    expect(mailDomainOf('broken')).toBe('')
  })

  it('both super-admin recipient modes resolve to exactly the one address', async () => {
    expect(await superAdminRecipients()).toEqual(['admin@registerdesk.in'])
    expect(await superAdminRecipientSources()).toEqual([{ key: 'admin', email: 'admin@registerdesk.in' }])
  })

  it('the .com domain appears nowhere in application source', () => {
    const hits = SOURCE.filter(f => /registerdesk\.com/i.test(read(f)))
    expect(hits).toEqual([])
  })
})

describe('every admin notification path uses the central helper', () => {
  it('the three admin senders read adminAlertRecipient(), never the bare constant', () => {
    for (const f of ['lib/notifications/superAdminRecipients.ts', 'lib/operations/alertDelivery.ts', 'app/api/auth/verify-otp/route.ts']) {
      const s = code(read(f))
      expect(s, f).toMatch(/adminAlertRecipient\(\)/)
      expect(s, f).not.toMatch(/\bADMIN_ALERT_EMAIL\b/)
    }
  })

  it('ADMIN_ALERT_EMAIL is read only by the helper itself and the read-only admin view', () => {
    const users = SOURCE.filter(f => /\bADMIN_ALERT_EMAIL\b/.test(code(read(f))))
    expect(users.sort()).toEqual(['app/api/admin/platform-email/route.ts', 'lib/notifications/adminAlertRecipient.ts'])
  })

  it('the outbox resolves super_admins only through superAdminRecipients / superAdminRecipientSources', () => {
    const s = code(read('lib/notifications/outbox.ts'))
    expect(s).toContain("if (a.kind === 'super_admins') return uniqueMailboxes(await superAdminRecipients())")
    expect(s).toContain('await superAdminRecipientSources()')
  })

  it('every super_admins notice is staged through the outbox (no sender names its own admin address)', () => {
    const sites = SOURCE.filter(f => /kind: 'super_admins'/.test(code(read(f))))
    for (const f of sites) {
      const s = code(read(f))
      expect(s, f).not.toMatch(/to:\s*['"`][^'"`]*@/)
    }
    // the known notice families, so a new one is a conscious addition
    expect(sites.sort()).toEqual([
      'lib/featureRequests/service.ts', 'lib/notifications/actionAlerts.ts', 'lib/notifications/outbox.ts',
      'lib/notifications/servicePurchaseAdminNotice.ts', 'lib/support/service.ts', 'lib/whatsappTemplates/service.ts',
    ])
  })

  it('no client component imports the recipient module or a platform delivery VALUE', () => {
    const client = SOURCE.filter(f => f.endsWith('.tsx') && /^\s*['"]use client['"]/.test(read(f)))
    for (const f of client) {
      const s = read(f)
      expect(s, f).not.toMatch(/from ['"]@\/lib\/notifications\/adminAlertRecipient['"]/)
      for (const m of s.matchAll(/^import\s+(type\s+)?[^\n]*from ['"]@\/lib\/notifications\/platformEmailDelivery['"]/gm)) expect(m[1], f).toBe('type ')
    }
  })
})

describe('critical alerts — dedupe, the 6-hour reminder and the bell id are unchanged in behaviour', () => {
  const HOUR = 60 * 60 * 1000
  const t0 = 1_800_000_000_000

  it('a first alert is sent; the same set within 6 h is deduped; after 6 h it is reminded', () => {
    expect(planAlertDelivery(undefined, 'a', t0).action).toBe('claim')
    const sent = { signature: 'a', lastSentAt: t0 }
    expect(planAlertDelivery(sent, 'a', t0 + 5 * HOUR).action).toBe('deduped')
    expect(planAlertDelivery(sent, 'a', t0 + 6 * HOUR).action).toBe('claim')
  })

  it('a NEW alert id is sent at once; an alert that merely resolved is not news', () => {
    const sent = { signature: 'a|b', lastSentAt: t0 }
    expect(planAlertDelivery(sent, 'a|b|c', t0 + HOUR).action).toBe('claim')
    expect(planAlertDelivery(sent, 'a', t0 + HOUR).action).toBe('deduped')
  })

  it('a live claim blocks a second run (no duplicate email)', () => {
    const claimed = { claim: { id: 'x', signature: 'a', at: t0, phase: 'sending' as const } }
    expect(planAlertDelivery(claimed, 'a', t0 + ALERT_CLAIM_TTL_MS - 1).action).toBe('in_flight')
  })

  it('the set is forgotten only after the clear grace', () => {
    const sent = { signature: 'a', lastSentAt: t0 }
    expect(planAlertClear(sent, t0)).toEqual({ emptySince: t0 })
    expect(planAlertClear({ ...sent, emptySince: t0 }, t0 + ALERT_CLEAR_GRACE_MS - 1)).toBeNull()
    expect(planAlertClear({ ...sent, emptySince: t0 }, t0 + ALERT_CLEAR_GRACE_MS)).toEqual({ signature: '', emptySince: null })
  })

  it('alertSetIsNew: true only for an alert id not in the delivered set (reminders and retries are not news)', () => {
    expect(alertSetIsNew(undefined, 'a')).toBe(true)
    expect(alertSetIsNew({ signature: 'a|b', lastSentAt: t0 }, 'a|b')).toBe(false)
    expect(alertSetIsNew({ signature: 'a|b', lastSentAt: t0 }, 'a')).toBe(false)
    expect(alertSetIsNew({ signature: 'a', lastSentAt: t0 }, 'a|c')).toBe(true)
    // a claim settled as sent counts as delivered
    expect(alertSetIsNew({ claim: { id: 'x', signature: 'a', at: t0, phase: 'sending' } }, 'a')).toBe(false)
  })

  it('opsAlertFeedId: one id per (set, incident) — stable across retries, new after a clear', () => {
    const a = opsAlertFeedId('a|b', null)
    expect(a).toBe(opsAlertFeedId('a|b', null))
    expect(a).not.toBe(opsAlertFeedId('a|b|c', null))
    expect(a).not.toBe(opsAlertFeedId('a|b', t0))
    expect(a).toMatch(/^[A-Za-z0-9_:.-]{1,200}$/)   // the admin feed id rule
  })
})
