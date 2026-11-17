// lib/rateLimit/shared — the Firestore-backed, cross-instance limiter (Phase 1A).
//
// Real emulator transactions: the property under test is that concurrent callers serialize
// on ONE counter, which only a real Firestore can demonstrate. Every key is prefixed with
// this process id so a shared, long-running emulator never mixes runs.

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 120_000
const P = `srl${process.pid}`

describeEmu('shared Firestore rate limiter', () => {
  let adminDb: import('firebase-admin/firestore').Firestore
  let lim: typeof import('@/lib/rateLimit/shared')
  const used: Array<[string, string]> = []
  let seq = 0

  const k = (label: string) => `${P}-${label}-${++seq}`
  const consume = (scope: string, key: string, limit: number, windowSeconds = 3600) => {
    used.push([scope, key])
    return lim.consumeSharedLimit({ scope, key, limit, windowSeconds })
  }
  const docOf = (scope: string, key: string) =>
    adminDb.collection(lim.SHARED_RATE_LIMIT_COLLECTION).doc(lim.sharedLimitDocId(scope, key)).get()

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb } = await import('@/lib/firebase/admin'))
    lim = await import('@/lib/rateLimit/shared')
  }, T)

  afterAll(async () => {
    for (const [scope, key] of used) {
      await adminDb.collection(lim.SHARED_RATE_LIMIT_COLLECTION).doc(lim.sharedLimitDocId(scope, key)).delete().catch(() => null)
    }
  }, T)

  it('admits EXACTLY `limit` requests when many arrive at once', async () => {
    const key = k('burst')
    const results = await Promise.all(Array.from({ length: 12 }, () => consume('test-burst', key, 5)))
    expect(results.filter(r => r.allowed)).toHaveLength(5)
    expect(results.filter(r => r.failedClosed)).toHaveLength(0)   // every denial is a COUNTED one
    expect((await docOf('test-burst', key)).data()?.count).toBe(5)
  }, T)

  it('a denied request writes nothing', async () => {
    const key = k('deny')
    for (let i = 0; i < 3; i++) await consume('test-deny', key, 3)
    const before = await docOf('test-deny', key)
    const denied = await consume('test-deny', key, 3)
    const after  = await docOf('test-deny', key)
    expect(denied.allowed).toBe(false)
    expect(after.data()?.count).toBe(3)
    expect(after.updateTime?.isEqual(before.updateTime!)).toBe(true)
  }, T)

  it('a new window starts again at 1', async () => {
    const key = k('window')
    expect((await consume('test-window', key, 2, 1)).allowed).toBe(true)
    expect((await consume('test-window', key, 2, 1)).allowed).toBe(true)
    expect((await consume('test-window', key, 2, 1)).allowed).toBe(false)
    await new Promise(r => setTimeout(r, 1_200))
    expect((await consume('test-window', key, 2, 1)).allowed).toBe(true)
    expect((await docOf('test-window', key)).data()?.count).toBe(1)
  }, T)

  it('a FUTURE windowStart (clock skew) is the current window — the counter is not reset', async () => {
    const key = k('skew')
    used.push(['test-skew', key])
    const ref = adminDb.collection(lim.SHARED_RATE_LIMIT_COLLECTION).doc(lim.sharedLimitDocId('test-skew', key))
    const future = new Date(Date.now() + 5 * 60_000)   // opened by an instance whose clock runs ahead
    await ref.set({ scope: 'test-skew', count: 2, windowStart: future, expiresAt: new Date(future.getTime() + 7200_000) })

    // Under the limit: counted ON TOP of the stored count, never restarted at 1.
    const ok = await lim.consumeSharedLimit({ scope: 'test-skew', key, limit: 3, windowSeconds: 3600 })
    expect(ok.allowed).toBe(true)
    let d = (await ref.get()).data()!
    expect(d.count).toBe(3)
    expect(d.windowStart.toMillis()).toBe(future.getTime())

    // At the limit: denied, and the stored window is left exactly as it was.
    const before = await ref.get()
    const denied = await lim.consumeSharedLimit({ scope: 'test-skew', key, limit: 3, windowSeconds: 3600 })
    expect(denied.allowed).toBe(false)
    expect(denied.failedClosed).toBeUndefined()
    d = (await ref.get()).data()!
    expect(d.count).toBe(3)
    expect((await ref.get()).updateTime?.isEqual(before.updateTime!)).toBe(true)
  }, T)

  it('scopes are independent counters for the same key', async () => {
    const key = k('scopes')
    expect((await consume('test-scope-a', key, 1)).allowed).toBe(true)
    expect((await consume('test-scope-a', key, 1)).allowed).toBe(false)
    expect((await consume('test-scope-b', key, 1)).allowed).toBe(true)
  }, T)

  it('stores neither the raw key nor anything but scope/count/window fields', async () => {
    const key = `${P}-203.0.113.77-person@example.com`
    await consume('test-privacy', key, 5)
    const id   = lim.sharedLimitDocId('test-privacy', key)
    const snap = await docOf('test-privacy', key)
    expect(id).toMatch(/^[0-9a-f]{64}$/)
    expect(id).not.toContain('203.0.113.77')
    expect(Object.keys(snap.data() ?? {}).sort()).toEqual(['count', 'expiresAt', 'scope', 'windowStart'])
    expect(JSON.stringify(snap.data())).not.toContain('203.0.113.77')
    expect(JSON.stringify(snap.data())).not.toContain('person@example.com')
    // TTL field: after the window ends.
    const d = snap.data()!
    expect(d.expiresAt.toMillis()).toBeGreaterThan(d.windowStart.toMillis() + 3600_000)
  }, T)

  it('fails CLOSED when the transaction cannot run', async () => {
    const spy = vi.spyOn(adminDb, 'runTransaction').mockRejectedValueOnce(new Error('unavailable'))
    try {
      const r = await consume('test-closed', k('closed'), 100)
      expect(r.allowed).toBe(false)
      expect(r.failedClosed).toBe(true)
    } finally {
      spy.mockRestore()
    }
  }, T)
})
