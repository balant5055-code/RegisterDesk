// RD-STAFF-SEC-02 — unit coverage for the gate idle policy (M3) and server-side current-password check (M1).
// The behaviour in a real browser (timers, tabs, IndexedDB) is exercised separately; this pins the policy and
// the wiring that must not drift.

import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  GATE_IDLE_TIMEOUT_MS, GATE_WARN_BEFORE_MS, GATE_LOGIN_PATH, isGateGuardEnabled,
} from '@/lib/session/gateSession'
import { verifyCurrentPassword } from '@/lib/staff/verifyPassword'

const read = (p: string) => readFileSync(resolve(process.cwd(), p), 'utf8')
const code = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, '').split(/\r?\n/).filter(l => !l.trim().startsWith('//')).join('\n')

describe('M3 · gate idle policy', () => {
  it('8 hours idle, warned 5 minutes before, back to the STAFF sign-in', () => {
    expect(GATE_IDLE_TIMEOUT_MS).toBe(8 * 60 * 60 * 1000)
    expect(GATE_WARN_BEFORE_MS).toBe(5 * 60 * 1000)
    expect(GATE_LOGIN_PATH).toBe('/staff/login')
  })

  it('runs only for a signed-in user, and never on a sign-in page (no redirect loop)', () => {
    expect(isGateGuardEnabled(false, '/ops/ev1')).toBe(false)
    expect(isGateGuardEnabled(true, '/ops/ev1')).toBe(true)
    expect(isGateGuardEnabled(true, '/staff')).toBe(true)
    expect(isGateGuardEnabled(true, '/staff/events')).toBe(true)
    expect(isGateGuardEnabled(true, '/staff/login')).toBe(false)
    expect(isGateGuardEnabled(true, '/staff/login/')).toBe(false)
    expect(isGateGuardEnabled(true, '/e/some-event/staff-login')).toBe(false)
    expect(isGateGuardEnabled(true, null)).toBe(true)
  })

  it('is mounted in BOTH gate layouts; the dashboard keeps its own guard and defaults', () => {
    for (const f of ['app/ops/layout.tsx', 'app/staff/layout.tsx']) expect(code(read(f)), f).toContain('<GateSessionGuard />')
    const guard = code(read('components/auth/GateSessionGuard.tsx'))
    expect(guard).toContain('idleTimeoutMs:           GATE_IDLE_TIMEOUT_MS')
    expect(guard).toContain('shareActivityAcrossTabs: true')
    const mgr = code(read('lib/session/useSessionManager.ts'))
    expect(mgr).toContain("const loginPath     = opts?.loginPath ?? '/login'")
    expect(mgr).toContain('const shareActivity = opts?.shareActivityAcrossTabs === true')
  })

  it('a timeout signs out and NEVER touches the offline check-in queue', () => {
    const mgr = code(read('lib/session/useSessionManager.ts'))
    expect(mgr).toContain('signOut(auth)')
    expect(mgr).not.toMatch(/offlineDb|indexedDB|clearQueue|deleteDatabase|clearDeviceCache/)
    expect(code(read('components/auth/GateSessionGuard.tsx'))).not.toMatch(/offlineDb|indexedDB|clearQueue|deleteDatabase/)
  })
})

describe('M1 · verifyCurrentPassword', () => {
  const reply = (ok: boolean, body: unknown) => vi.fn(async () => ({ ok, status: ok ? 200 : 400, json: async () => body }))
  const args = { uid: 'u1', email: 'gate@staff.registerdesk.invalid', currentPassword: 'Secret-Passw0rd' }

  it('accepts only when the password opens THIS account', async () => {
    expect(await verifyCurrentPassword(args, reply(true, { localId: 'u1' }))).toEqual({ ok: true })
    expect(await verifyCurrentPassword(args, reply(true, { localId: 'someone-else' })))
      .toEqual({ ok: false, status: 403, code: 'ACCOUNT_MISMATCH' })
  })

  it('maps Firebase refusals; anything unknown fails CLOSED', async () => {
    for (const m of ['INVALID_PASSWORD', 'INVALID_LOGIN_CREDENTIALS', 'EMAIL_NOT_FOUND', 'USER_DISABLED']) {
      expect(await verifyCurrentPassword(args, reply(false, { error: { message: m } }))).toMatchObject({ ok: false, status: 403, code: 'CURRENT_PASSWORD_INVALID' })
    }
    expect(await verifyCurrentPassword(args, reply(false, { error: { message: 'TOO_MANY_ATTEMPTS_TRY_LATER : x' } }))).toMatchObject({ status: 429 })
    expect(await verifyCurrentPassword(args, reply(false, { error: { message: 'SOMETHING_NEW' } }))).toMatchObject({ ok: false, status: 503 })
    expect(await verifyCurrentPassword(args, vi.fn(async () => { throw new Error('network') }))).toMatchObject({ ok: false, status: 503 })
    expect(await verifyCurrentPassword({ ...args, currentPassword: '' }, reply(true, { localId: 'u1' }))).toMatchObject({ ok: false, status: 400 })
  })

  it('never logs the password', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const spyW = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await verifyCurrentPassword(args, reply(false, { error: { message: 'INVALID_PASSWORD' } }))
    expect(JSON.stringify([spy.mock.calls, spyW.mock.calls])).not.toContain(args.currentPassword)
  })
})
