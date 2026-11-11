// RD-B11 D11 — firestore.rules for users/{uid}/campaignDrafts, exercised with CLIENT credentials:
// the browser can never write `publishAgreement` (the server-built acceptance record) on a campaign
// draft, at create or update, while ordinary wizard writes keep working.
//
// Same isolation as userProfileRules.emu: the rules are loaded FROM DISK into this suite's OWN
// emulator project (documents + rules), never the shared project other suites and the dev server
// run under. A real user ID token from the Auth emulator drives the Firestore REST API, so the
// emulator evaluates the rules exactly as for the browser SDK.

import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 120_000

const FS_HOST   = process.env.FIRESTORE_EMULATOR_HOST ?? '127.0.0.1:8080'
const AUTH_HOST = process.env.FIREBASE_AUTH_EMULATOR_HOST ?? '127.0.0.1:9099'
const PROJECT   = 'demo-registerdesk-campaign-draft-rules'
const API_KEY   = process.env.NEXT_PUBLIC_FIREBASE_API_KEY ?? 'demo-api-key'
const DOCS      = `http://${FS_HOST}/v1/projects/${PROJECT}/databases/(default)/documents`

describeEmu('firestore.rules · campaignDrafts.publishAgreement is server-only', () => {
  let adminDb: import('firebase-admin/firestore').Firestore
  let adminAuth: import('firebase-admin/auth').Auth
  const uid = `rsvrules-${process.pid}`
  let token = ''

  async function idToken(u: string): Promise<string> {
    const custom = await adminAuth.createCustomToken(u)
    const res = await fetch(`http://${AUTH_HOST}/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=${API_KEY}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: custom, returnSecureToken: true }),
    })
    const body = await res.json() as { idToken?: string }
    if (!body.idToken) throw new Error(`no idToken: ${JSON.stringify(body)}`)
    return body.idToken
  }
  const draftFields = (extra: Record<string, unknown> = {}) => ({
    status: { stringValue: 'draft' }, campaignType: { stringValue: 'donation_only' },
    publishedCampaignId: { nullValue: null }, publishedSlug: { nullValue: null }, ...extra,
  })
  const forged = { mapValue: { fields: { version: { stringValue: '2026-10-30' }, acceptedBy: { stringValue: 'someone' } } } }
  const create = async (id: string, fields: Record<string, unknown>) => (await fetch(`${DOCS}/users/${uid}/campaignDrafts?documentId=${id}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ fields }),
  })).status
  const patch = async (id: string, field: string, value: unknown) => (await fetch(`${DOCS}/users/${uid}/campaignDrafts/${id}?updateMask.fieldPaths=${field}`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ fields: { [field]: value } }),
  })).status

  beforeAll(async () => {
    if (!PROJECT.startsWith('demo-')) throw new Error('demo project only')
    ;({ adminAuth } = await import('@/lib/firebase/admin'))
    const { initializeApp, getApps } = await import('firebase-admin/app')
    const { getFirestore } = await import('firebase-admin/firestore')
    const app = getApps().find(a => a.name === PROJECT) ?? initializeApp({ projectId: PROJECT }, PROJECT)
    adminDb = getFirestore(app)
    const rules = readFileSync(resolve(process.cwd(), 'firestore.rules'), 'utf8')
    const res = await fetch(`http://${FS_HOST}/emulator/v1/projects/${PROJECT}:securityRules`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rules: { files: [{ name: 'firestore.rules', content: rules }] } }),
    })
    if (!res.ok) throw new Error(`could not load firestore.rules into the emulator: ${res.status}`)
    await adminAuth.createUser({ uid, email: `${uid}@rd.test`, password: 'RulesPassw0rd!' }).catch(() => null)
    token = await idToken(uid)
  }, T)

  afterAll(async () => {
    if (adminDb) await adminDb.recursiveDelete(adminDb.doc(`users/${uid}`)).catch(() => null)
    await adminAuth?.deleteUser(uid).catch(() => null)
  }, T)

  it('a client CREATE carrying publishAgreement is denied; the same draft without it is allowed', async () => {
    expect(await create('withagree', draftFields({ publishAgreement: forged }))).toBe(403)
    expect(await create('plain', draftFields())).toBe(200)
  }, T)

  it('a client UPDATE of publishAgreement is denied (before and after publish); wizard fields still update', async () => {
    expect(await create('upd', draftFields())).toBe(200)
    expect(await patch('upd', 'publishAgreement', forged)).toBe(403)
    expect(await patch('upd', 'campaignType', { stringValue: 'donation_only' })).toBe(200)
    // After the server published it (Admin SDK, rules bypassed), the record still cannot be overwritten.
    await adminDb.doc(`users/${uid}/campaignDrafts/upd`).set({ status: 'published', publishAgreement: { version: '2026-10-30', acceptedBy: uid } }, { merge: true })
    expect(await patch('upd', 'publishAgreement', forged)).toBe(403)
    expect((await adminDb.doc(`users/${uid}/campaignDrafts/upd`).get()).data()?.publishAgreement).toMatchObject({ acceptedBy: uid })
  }, T)
})
