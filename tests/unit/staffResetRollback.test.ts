// RD-STAFF-SEC-02 L1 — an organizer password reset can fail at any step and never leave a temporary password
// that is NOT marked "must change".
//
// Order under test (lib/staff/service.resetStaffPassword):
//   1. mustChangePassword = true   fails → nothing changed: the Auth password is never touched
//   2. Auth password = temporary   fails → the flag is restored to what it was; 500, no password returned
//   3. revoke sessions             fails → logged; the reset stands with the flag set (sessions expire ≤ 1 h)
// The Admin SDK is mocked so each step can be made to fail deterministically.

import { describe, it, expect, vi, beforeEach } from 'vitest'

interface Doc { [k: string]: unknown }
const store = new Map<string, Doc>()
const calls: string[] = []
const fail = { flagSet: false, authUpdate: false, revoke: false, flagRestore: false }

vi.mock('firebase-admin/firestore', () => ({ FieldValue: { serverTimestamp: () => 'TS' } }))
vi.mock('@/lib/team/audit', () => ({ logTeamAction: vi.fn(async () => { calls.push('audit') }) }))
vi.mock('@/lib/firebase/admin', () => {
  const docRef = (path: string) => ({
    get: async () => ({ exists: store.has(path), data: () => store.get(path) }),
    update: async (patch: Doc) => {
      // The reset writes the flag at most twice: the first write sets it, a second one restores it.
      const restoring = calls.some(c => c.startsWith('flag:'))
      if (!restoring && fail.flagSet)    { calls.push('flag:FAIL'); throw new Error('flag write failed') }
      if (restoring  && fail.flagRestore) { calls.push('restore:FAIL'); throw new Error('restore failed') }
      calls.push(restoring ? `restore:${String(patch.mustChangePassword)}` : 'flag:true')
      store.set(path, { ...store.get(path), ...patch })
    },
  })
  return {
    adminDb: { collection: (c: string) => ({ doc: (id: string) => docRef(`${c}/${id}`) }) },
    adminAuth: {
      updateUser: vi.fn(async (_uid: string, p: { password?: string }) => {
        if (fail.authUpdate) { calls.push('auth:FAIL'); throw Object.assign(new Error('auth down'), { code: 'auth/internal-error' }) }
        calls.push(p.password ? 'auth:password' : 'auth:other')
      }),
      revokeRefreshTokens: vi.fn(async () => {
        if (fail.revoke) { calls.push('revoke:FAIL'); throw new Error('revoke failed') }
        calls.push('revoke')
      }),
    },
  }
})

const ORG = 'org-1', STAFF = 'staff-1'
const seed = (mustChangePassword: boolean) => store.set(`staffAccounts/${STAFF}`, {
  staffId: STAFF, organizerUid: ORG, username: 'gate.one', displayName: 'Gate One', role: 'checkin_lead',
  status: 'active', eventIds: ['ev1'], mustChangePassword,
})
const flag = () => store.get(`staffAccounts/${STAFF}`)?.mustChangePassword

describe('RD-STAFF-SEC-02 L1 · resetStaffPassword is safe at every failure point', () => {
  let svc: typeof import('@/lib/staff/service')
  beforeEach(async () => {
    store.clear(); calls.length = 0
    Object.assign(fail, { flagSet: false, authUpdate: false, revoke: false, flagRestore: false })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    svc = await import('@/lib/staff/service')
  })

  it('success: flag FIRST, then the password, then the revoke, then the audit', async () => {
    seed(false)
    const r = await svc.resetStaffPassword({ organizerUid: ORG, staffId: STAFF })
    expect(r.ok).toBe(true)
    await Promise.resolve()
    expect(calls).toEqual(['flag:true', 'auth:password', 'revoke', 'audit'])
    expect(flag()).toBe(true)
  })

  it('step 1 fails (flag write): the Auth password is never changed and no password is returned', async () => {
    seed(false)
    fail.flagSet = true
    await expect(svc.resetStaffPassword({ organizerUid: ORG, staffId: STAFF })).rejects.toThrow()
    expect(calls).toEqual(['flag:FAIL'])
    expect(flag()).toBe(false)
  })

  it('step 2 fails (Auth update): the flag is put back as it was; 500; no temporary password leaks', async () => {
    seed(false)
    fail.authUpdate = true
    const r = await svc.resetStaffPassword({ organizerUid: ORG, staffId: STAFF })
    expect(r).toEqual({ ok: false, status: 500, error: 'Could not issue a new password. Nothing was changed — please try again.' })
    expect(calls).toEqual(['flag:true', 'auth:FAIL', 'restore:false'])
    expect(flag()).toBe(false)
  })

  it('step 2 fails for an account ALREADY awaiting a change: the flag stays true', async () => {
    seed(true)
    fail.authUpdate = true
    const r = await svc.resetStaffPassword({ organizerUid: ORG, staffId: STAFF })
    expect(r.ok).toBe(false)
    expect(calls).toEqual(['flag:true', 'auth:FAIL', 'restore:true'])
    expect(flag()).toBe(true)
  })

  it('step 2 fails AND the restore fails: the flag is left TRUE — the safe direction — and 500 is returned', async () => {
    seed(false)
    fail.authUpdate = true; fail.flagRestore = true
    const r = await svc.resetStaffPassword({ organizerUid: ORG, staffId: STAFF })
    expect(r.ok).toBe(false)
    expect(calls).toEqual(['flag:true', 'auth:FAIL', 'restore:FAIL'])
    expect(flag()).toBe(true)     // at worst the staff member is asked to change a password that still works
  })

  it('step 3 fails (revoke): the reset stands with the flag set; the failure is logged without secrets', async () => {
    seed(false)
    fail.revoke = true
    const r = await svc.resetStaffPassword({ organizerUid: ORG, staffId: STAFF })
    expect(r.ok).toBe(true)
    expect(calls.slice(0, 3)).toEqual(['flag:true', 'auth:password', 'revoke:FAIL'])
    expect(flag()).toBe(true)
    const logged = JSON.stringify((console.error as unknown as { mock: { calls: unknown[][] } }).mock.calls)
    if (r.ok) expect(logged).not.toContain(r.data.temporaryPassword)
  })

  it('a removed (tombstoned) account cannot be reset at all', async () => {
    store.set(`staffAccounts/${STAFF}`, { staffId: STAFF, organizerUid: ORG, username: 'gate.one', status: 'removed' })
    const r = await svc.resetStaffPassword({ organizerUid: ORG, staffId: STAFF })
    expect(r).toMatchObject({ ok: false, status: 404 })
    expect(calls).toEqual([])
  })
})
