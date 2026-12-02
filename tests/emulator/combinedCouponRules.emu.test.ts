// RD-COUPON-COMBINED · Stage 9 — the coupon collections stay SERVER-ONLY under the repository's firestore.rules.
// Reads and writes go through the CLIENT SDK signed in as an ordinary organizer (the Admin SDK bypasses rules and
// would prove nothing): licence coupons, the new immutable redemption records, and version-2 licence orders.

import { describe, it, expect, beforeAll, afterAll } from 'vitest'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const AUTH_EMULATOR = process.env.FIREBASE_AUTH_EMULATOR_HOST
const describeEmu = EMULATOR && AUTH_EMULATOR ? describe : describe.skip
const T = 120_000
const P = process.pid

describeEmu('RD-COUPON-COMBINED · firestore.rules deny clients every coupon collection', () => {
  let clientApp: import('firebase/app').FirebaseApp
  let db: import('firebase/firestore').Firestore
  let fs: typeof import('firebase/firestore')
  let uid = ''
  const EMAIL = `ccrules-${P}@rd.test`
  const PASSWORD = 'RulesPassw0rd!123'
  const seeded: string[] = []
  const ID = `ccr-${P}`

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    const { adminDb, adminAuth } = await import('@/lib/firebase/admin')
    const existing = await adminAuth.getUserByEmail(EMAIL).catch(() => null)
    if (existing) await adminAuth.deleteUser(existing.uid).catch(() => null)
    uid = (await adminAuth.createUser({ email: EMAIL, password: PASSWORD, emailVerified: true })).uid
    for (const [p, data] of [
      [`licenseCoupons/${ID}`, { code: ID, scope: 'combined', type: 'percentage', value: 10, currentUses: 0, enabled: true }],
      [`licenseCouponRedemptions/${ID}`, { code: ID, orderId: `add_${ID}`, orderType: 'add', organizerUid: uid, pricingVersion: 2, payablePaise: 100 }],
      [`licenseOrders/add_${ID}`, { orderId: `add_${ID}`, organizerUid: uid, status: 'created', pricingVersion: 2, amountPaise: 100, couponCode: ID }],
    ] as const) { await adminDb.doc(p).set(data as Record<string, unknown>); seeded.push(p) }

    const { initializeApp } = await import('firebase/app')
    const authMod = await import('firebase/auth')
    fs = await import('firebase/firestore')
    clientApp = initializeApp({ apiKey: 'demo-key', projectId: process.env.GCLOUD_PROJECT!, authDomain: `${process.env.GCLOUD_PROJECT}.firebaseapp.com` }, `ccrules-${P}`)
    const auth = authMod.getAuth(clientApp)
    authMod.connectAuthEmulator(auth, `http://${AUTH_EMULATOR}`, { disableWarnings: true })
    const [host, port] = EMULATOR!.split(':')
    db = fs.getFirestore(clientApp)
    fs.connectFirestoreEmulator(db, host, Number(port))
    await authMod.signInWithEmailAndPassword(auth, EMAIL, PASSWORD)
  }, T)

  afterAll(async () => {
    const { adminDb, adminAuth } = await import('@/lib/firebase/admin')
    for (const p of seeded) await adminDb.doc(p).delete().catch(() => null)
    await adminAuth.deleteUser(uid).catch(() => null)
    const { deleteApp } = await import('firebase/app')
    await deleteApp(clientApp).catch(() => null)
  }, T)

  const denied = async (op: Promise<unknown>) => {
    try { await op; return false } catch (e) { return (e as { code?: string }).code === 'permission-denied' }
  }

  it('reads, queries, creates, updates and deletes are all denied — even on the organizer’s own records', async () => {
    const own: Array<[string, string]> = [['licenseCoupons', ID], ['licenseCouponRedemptions', ID], ['licenseOrders', `add_${ID}`]]
    for (const [col, id] of own) {
      const ref = fs.doc(db, col, id)
      expect(await denied(fs.getDoc(ref)), `${col} read`).toBe(true)
      expect(await denied(fs.setDoc(fs.doc(db, col, `${id}-new`), { organizerUid: uid, forged: true })), `${col} create`).toBe(true)
      expect(await denied(fs.deleteDoc(ref)), `${col} delete`).toBe(true)
    }
    // the tampering that would matter: forge a redemption, reset usage, rewrite a v2 order's payable
    expect(await denied(fs.setDoc(fs.doc(db, 'licenseCouponRedemptions', `forged-${P}`), { code: ID, organizerUid: uid, payablePaise: 0 })), 'forge a redemption').toBe(true)
    expect(await denied(fs.updateDoc(fs.doc(db, 'licenseCoupons', ID), { currentUses: 0 })), 'reset usage').toBe(true)
    expect(await denied(fs.updateDoc(fs.doc(db, 'licenseOrders', `add_${ID}`), { amountPaise: 0, settlementMode: 'free_coupon' })), 'rewrite payable').toBe(true)
    expect(await denied(fs.getDocs(fs.query(fs.collection(db, 'licenseCouponRedemptions'), fs.where('organizerUid', '==', uid)))), 'query redemptions').toBe(true)
  }, T)
})
