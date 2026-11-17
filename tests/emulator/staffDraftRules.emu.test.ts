// RD-STAFF-SEC-02 H1 — firestore.rules deny a gate STAFF credential direct access to organizer drafts and to
// creating an organizer profile, proved through the REAL rules engine with the CLIENT SDK (the Admin SDK
// bypasses rules, so it is used only to seed).
//
// A staff credential is recognised two independent ways, and each is tested on its own:
//   • by its reserved sign-in address (…@staff.registerdesk.invalid) — no read needed;
//   • by its staffAccounts/{uid} profile — which also covers a REMOVED operator's tombstone.
// An organizer is the control: every operation denied to staff is allowed to them, so the denials prove the
// staff guard, not a broken client.
//
// PRIVATE project only: this file loads THIS tree's firestore.rules into its own emulator project, so the
// shared default project (and whatever runs against it) is never affected.

import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 120_000
const PROJECT = process.env.GCLOUD_PROJECT ?? ''
const P = `sdr-${process.pid}`
const ORG = `${P}-org`, ORG_NEW = `${P}-orgnew`
const STAFF_BY_EMAIL = `${P}-se`, STAFF_BY_PROFILE = `${P}-sp`

describeEmu('RD-STAFF-SEC-02 H1 · firestore.rules keep staff credentials out of organizer drafts', () => {
  let fs: typeof import('firebase/firestore')
  let adminDb: typeof import('@/lib/firebase/admin').adminDb
  const apps: import('firebase/app').FirebaseApp[] = []

  async function clientAs(uid: string, email: string): Promise<import('firebase/firestore').Firestore> {
    const { initializeApp } = await import('firebase/app')
    const app = initializeApp({ apiKey: 'demo-key', projectId: PROJECT }, `${P}-${uid}`)
    apps.push(app)
    const db = fs.getFirestore(app)
    const [host, port] = EMULATOR!.split(':')
    fs.connectFirestoreEmulator(db, host, Number(port), { mockUserToken: { sub: uid, user_id: uid, email, email_verified: true } })
    return db
  }
  // The emulator's message names the rule line that said no; the CODE is the contract.
  const denied = async (p: Promise<unknown>) => { await expect(p).rejects.toMatchObject({ code: 'permission-denied' }) }

  beforeAll(async () => {
    if (!PROJECT.startsWith('demo-') || PROJECT === 'demo-registerdesk') throw new Error('private demo-* project only')
    const rules = readFileSync(resolve(process.cwd(), 'firestore.rules'), 'utf8')
    const put = await fetch(`http://${EMULATOR}/emulator/v1/projects/${PROJECT}:securityRules`, {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ rules: { files: [{ name: 'firestore.rules', content: rules }] } }),
    })
    if (!put.ok) throw new Error(`loading rules failed: ${put.status} ${await put.text()}`)
    fs = await import('firebase/firestore')
    ;({ adminDb } = await import('@/lib/firebase/admin'))
    await adminDb.doc(`staffAccounts/${STAFF_BY_PROFILE}`).set({ staffId: STAFF_BY_PROFILE, organizerUid: ORG, username: 'sdr', status: 'removed', eventIds: [] })
    for (const uid of [ORG, STAFF_BY_EMAIL, STAFF_BY_PROFILE]) {
      await adminDb.doc(`users/${uid}/eventDrafts/seed`).set({ status: 'draft', currentStep: 1 })
      await adminDb.doc(`users/${uid}/campaignDrafts/seed`).set({ status: 'draft', title: 'Seed', publishedCampaignId: null, publishedSlug: null })
    }
  }, T)

  afterAll(async () => {
    const { deleteApp } = await import('firebase/app')
    for (const a of apps) await deleteApp(a).catch(() => null)
    for (const uid of [ORG, ORG_NEW, STAFF_BY_EMAIL, STAFF_BY_PROFILE]) await adminDb.recursiveDelete(adminDb.doc(`users/${uid}`)).catch(() => null)
    await adminDb.doc(`staffAccounts/${STAFF_BY_PROFILE}`).delete().catch(() => null)
  }, T)

  const newDraft  = { status: 'draft', currentStep: 1 }
  const newCamp   = { status: 'draft', title: 'New', publishedCampaignId: null, publishedSlug: null }
  const profile   = { role: 'organizer', emailVerified: false, verification: { email: { verified: false } }, trust: { score: 0 }, accountStatus: 'pending' }

  it('CONTROL · an organizer reads, creates and updates both kinds of draft, and creates a profile', async () => {
    const db = await clientAs(ORG, `${ORG}@rd.test`)
    expect((await fs.getDoc(fs.doc(db, `users/${ORG}/eventDrafts/seed`))).exists()).toBe(true)
    await fs.setDoc(fs.doc(db, `users/${ORG}/eventDrafts/new`), newDraft)
    await fs.updateDoc(fs.doc(db, `users/${ORG}/eventDrafts/seed`), { currentStep: 2 })
    expect((await fs.getDoc(fs.doc(db, `users/${ORG}/campaignDrafts/seed`))).exists()).toBe(true)
    await fs.setDoc(fs.doc(db, `users/${ORG}/campaignDrafts/new`), newCamp)
    await fs.updateDoc(fs.doc(db, `users/${ORG}/campaignDrafts/seed`), { title: 'Edited' })
    const fresh = await clientAs(ORG_NEW, `${ORG_NEW}@rd.test`)
    await fs.setDoc(fs.doc(fresh, `users/${ORG_NEW}`), profile)
  }, T)

  for (const [label, uid, email] of [
    ['identified by its .invalid sign-in address (no profile needed)', STAFF_BY_EMAIL, `${STAFF_BY_EMAIL}@staff.registerdesk.invalid`],
    ['identified by its staffAccounts profile (a removed tombstone)', STAFF_BY_PROFILE, `${STAFF_BY_PROFILE}@example.com`],
  ] as const) {
    describe(`a staff credential ${label}`, () => {
      it('cannot read, create or update eventDrafts under its own uid', async () => {
        const db = await clientAs(uid, email)
        await denied(fs.getDoc(fs.doc(db, `users/${uid}/eventDrafts/seed`)))
        await denied(fs.setDoc(fs.doc(db, `users/${uid}/eventDrafts/new`), newDraft))
        await denied(fs.updateDoc(fs.doc(db, `users/${uid}/eventDrafts/seed`), { currentStep: 2 }))
      }, T)

      it('cannot read, create or update campaignDrafts under its own uid', async () => {
        const db = await clientAs(uid, email)
        await denied(fs.getDoc(fs.doc(db, `users/${uid}/campaignDrafts/seed`)))
        await denied(fs.setDoc(fs.doc(db, `users/${uid}/campaignDrafts/new`), newCamp))
        await denied(fs.updateDoc(fs.doc(db, `users/${uid}/campaignDrafts/seed`), { title: 'Edited' }))
      }, T)

      it('cannot create an organizer profile for itself', async () => {
        const db = await clientAs(uid, email)
        await denied(fs.setDoc(fs.doc(db, `users/${uid}`), profile))
      }, T)

      it("cannot reach the organizer's drafts either (unchanged owner-only rule)", async () => {
        const db = await clientAs(uid, email)
        await denied(fs.getDoc(fs.doc(db, `users/${ORG}/eventDrafts/seed`)))
        await denied(fs.getDoc(fs.doc(db, `users/${ORG}/campaignDrafts/seed`)))
      }, T)
    })
  }
})
