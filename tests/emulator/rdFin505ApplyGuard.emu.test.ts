// RD-FIN-505 · the REAL CLI (scripts/repair-rd-fin-505.ts, behind lib/finance/repairs/rdFin505ApplyGuard.ts) run as a
// subprocess against the emulator holding a reproduction of the reviewed production state. Proves through the CLI:
//   • dry run is the default and writes nothing;
//   • the production confirmation flag is refused on the emulator; an ambiguous environment refuses --apply;
//   • missing / changed preconditions → NOT APPLIED and ZERO writes (whole-database diff);
//   • a successful apply writes EXACTLY the eight reviewed documents (wallet + six clawbacks + marker);
//   • a repeated apply — sequential or concurrent — never applies twice.
// The apply path after the guard is ONE code path for both targets (applyRd505Repair); the production branch of the
// guard itself is proven in tests/unit/rdFin505ApplyGuard.test.ts (it cannot be exercised without production).
// Demo-* project only; the namespace is wiped before each test.

import { describe, it, expect, beforeAll, beforeEach } from 'vitest'
import { spawn } from 'node:child_process'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const PROJECT = process.env.GCLOUD_PROJECT ?? ''
const describeEmu = EMULATOR ? describe : describe.skip
const T = 300_000
const DAY = 86_400_000

const ORG = '6WwbkmjkjecWypPJMGJRncm29f22'
const EVENT = 'noyyal-marathon-2026'
const SETTLED = 33_226_100
const AFFECTED = [
  { tx: 'ptx_17852641-9f86-4050-91db-45832eeb1eaf', refund: 'rfnd_TQSGKZY5aLVOcO', net: 100, charged: 104 },
  { tx: 'ptx_84a92bee-4734-4794-b1c1-7e19451a036d', refund: 'rfnd_TQSTJUruhUxNJD', net: 100, charged: 104 },
  { tx: 'ptx_c7a7ade0-9d04-4609-b59a-edcb7c0130bd', refund: 'rfnd_TQSTszAp3G87E5', net: 100, charged: 104 },
  { tx: 'ptx_c7d33c80-887f-45b9-9dc8-0fe9c0ae7c55', refund: 'rfnd_TQSLtRVwVrnI0U', net: 100, charged: 104 },
  { tx: 'ptx_d1b07a38-9fe0-4ad1-9602-c6c7c97e3a08', refund: 'rfnd_TQSTc2XQ7HABLX', net: 100, charged: 104 },
  { tx: 'ptx_ca16b54a-2494-4748-bc66-8b12dad4bc33', refund: 'rfnd_TQSMs43Z4W4Ofz', net: 50_000, charged: 51_840 },
]
const BLOCKED = [
  { tx: 'ptx_ad0274ba-34f4-48d6-9cad-717e37eb1103', net: 50_000, daysAgo: 115 },
  { tx: 'ptx_454f4f2c-459c-4b1b-8660-58874dd15ca9', net: 25_000, daysAgo: 114 },
]
const REFUNDED_UNRELEASED = [
  { tx: 'ptx_51c1c9f4-9ef3-4448-9d74-d53548df712d', net: 50_000 },
  { tx: 'ptx_b67631dd-59c3-4f75-a5d8-7308d1bfff98', net: 50_000 },
]
const regId = (tx: string) => tx.slice('ptx_'.length)
const MARKER = 'adminAuditLogs/finance_repair_RD-FIN-505-2026-12'
/** The eight documents reviewed for the production apply — and nothing else. */
const REVIEWED_WRITES = [MARKER, `organizerRevenueWallets/${ORG}`, ...AFFECTED.map(a => `walletClawbacks/clawback_${a.tx}`)].sort()

/** Runs the real CLI against the emulator (explicit minimal environment — never inherits credentials). */
function cli(args: string[], extra: Record<string, string> = {}): Promise<{ status: number | null; out: string }> {
  const base: Record<string, string> = {}
  for (const k of ['PATH', 'Path', 'SystemRoot', 'ComSpec', 'APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'HOME', 'TEMP', 'TMP', 'npm_config_cache']) if (process.env[k]) base[k] = process.env[k]!
  const env = {
    ...base, FIRESTORE_EMULATOR_HOST: EMULATOR!, GCLOUD_PROJECT: PROJECT, NEXT_PUBLIC_FIREBASE_PROJECT_ID: PROJECT,
    FIREBASE_SERVICE_ACCOUNT_KEY: 'unused-on-emulator', TICKET_SECRET: 'test-ticket-secret', NEXT_PUBLIC_APP_URL: 'https://test.local',
    ATTENDEE_SESSION_SECRET: 'test-attendee-session-secret-0123456789-abcdefXYZ', ...extra,
  }
  return new Promise(resolve => {
    const p = spawn('npx', ['--yes', 'tsx', '--tsconfig', 'tsconfig.json', 'scripts/repair-rd-fin-505.ts', ...args], { env, shell: process.platform === 'win32' })
    let out = ''
    p.stdout.on('data', d => { out += d }); p.stderr.on('data', d => { out += d })
    p.on('close', status => resolve({ status, out }))
  })
}
const APPLY = ['--apply', '--actor', 'rdfin505-emu-super-admin', '--reason', 'emulator-guard-verification-of-RD-FIN-505']

describeEmu('RD-FIN-505 · CLI + production-apply guard on the emulator', () => {
  let db: import('firebase-admin/firestore').Firestore

  const wipe = async () => {
    const r = await fetch(`http://${EMULATOR}/emulator/v1/projects/${PROJECT}/databases/(default)/documents`, { method: 'DELETE' })
    if (!r.ok) throw new Error(`emulator wipe failed: ${r.status}`)
  }
  const dump = async (): Promise<Record<string, string>> => {
    const out: Record<string, string> = {}
    for (const col of await db.listCollections()) {
      for (const d of (await col.get()).docs) out[d.ref.path] = JSON.stringify(d.data(), (_k, v) => (v && typeof v === 'object' && typeof v.toMillis === 'function' ? `ts:${v.toMillis()}` : v))
    }
    return out
  }
  const changed = (a: Record<string, string>, b: Record<string, string>) => Object.keys({ ...a, ...b }).filter(k => a[k] !== b[k]).sort()

  async function seed() {
    const ago = (d: number) => new Date(Date.now() - d * DAY)
    const b = db.batch()
    b.set(db.doc(`organizerRevenueWallets/${ORG}`), { organizerUid: ORG, pendingPaise: 24_500, availablePaise: 0, inTransitPaise: 0, settledPaise: SETTLED })
    b.set(db.doc(`events/${EVENT}`), { uid: ORG, slug: EVENT, lifecycleStatus: 'published' })
    b.set(db.doc('system/businessConfiguration'), { _meta: { version: 27 }, settlements: { autoRelease: false } })
    const row = (id: string, net: number, charged: number, extra: Record<string, unknown>) => ({
      transactionId: id, type: 'event_registration', organizerUid: ORG, entityId: EVENT, entityType: 'event', sourceType: 'registration',
      sourceId: regId(id), netSettlementPaise: net, grossAmountPaise: charged, financials: { chargeAmountPaise: charged },
      gatewayPaymentId: `pay_${regId(id).slice(0, 8)}`, currency: 'INR', ...extra,
    })
    for (const a of AFFECTED) {
      b.set(db.doc(`platformTransactions/${a.tx}`), row(a.tx, a.net, a.charged, { status: 'refunded', releaseStatus: 'released', paidAt: ago(125), releasedAt: ago(122) }))
      b.set(db.doc(`registrationRefunds/${a.refund}`), {
        status: 'processed', ledgerReversed: true, registrationId: regId(a.tx), organizerUid: ORG, eventSlug: EVENT,
        gatewayPaymentId: `pay_${regId(a.tx).slice(0, 8)}`, gatewayRefundId: a.refund, amountPaise: a.charged,
      })
      b.set(db.doc(`registrations/${regId(a.tx)}`), { organizerUid: ORG, eventSlug: EVENT, status: 'cancelled', paymentStatus: 'refunded', refundId: a.refund, refundedAt: ago(120) })
    }
    for (const x of BLOCKED) {
      b.set(db.doc(`platformTransactions/${x.tx}`), row(x.tx, x.net, x.net, { status: 'completed', releaseStatus: 'pending', paidAt: ago(x.daysAgo) }))
      b.set(db.doc(`registrations/${regId(x.tx)}`), { organizerUid: ORG, eventSlug: EVENT, status: 'confirmed', paymentStatus: 'paid' })
    }
    for (const x of REFUNDED_UNRELEASED) b.set(db.doc(`platformTransactions/${x.tx}`), row(x.tx, x.net, x.net, { status: 'refunded', releaseStatus: 'pending', paidAt: ago(118) }))
    // an unrelated organizer that must never be touched
    b.set(db.doc('organizerRevenueWallets/rdfin505-guard-other'), { organizerUid: 'rdfin505-guard-other', pendingPaise: 9_900, availablePaise: 1_234, inTransitPaise: 0, settledPaise: 0 })
    await b.commit()
  }

  beforeAll(async () => {
    if (!PROJECT.startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
  }, T)
  beforeEach(async () => { await wipe(); await seed() }, T)

  it('dry run is the default: exit 0, the reviewed plan, ZERO writes', async () => {
    const before = await dump()
    const r = await cli([])
    expect(r.status, r.out).toBe(0)
    expect(r.out).toContain('mode dry-run')
    expect(r.out).toContain('Total historical clawback: 100 + 100 + 100 + 100 + 100 + 50000 = 50500 paise (₹505.00)')
    expect(r.out).toContain('proposed 24500 + 50500 = 75000 (₹750.00)')
    expect(changed(before, await dump())).toEqual([])
  }, T)

  it('the production confirmation flag is refused on the emulator; an ambiguous environment refuses --apply — ZERO writes', async () => {
    const before = await dump()
    const a = await cli([...APPLY, '--confirm-production-repair', 'RD-FIN-505-2026-12'])
    expect(a.status, a.out).toBe(2)
    expect(a.out).toContain('REFUSED (CONFIRM_ON_EMULATOR)')
    const b = await cli(APPLY, { GCLOUD_PROJECT: 'registerdesk-c91a3', NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'registerdesk-c91a3' })
    expect(b.status, b.out).toBe(2)
    expect(b.out).toContain('REFUSED (AMBIGUOUS_TARGET)')
    expect(changed(before, await dump())).toEqual([])
  }, T)

  it('missing or changed preconditions → NOT APPLIED, exit 1, ZERO writes', async () => {
    const cases: Array<[string, () => Promise<unknown>, RegExp]> = [
      ['missing refund', () => db.doc(`registrationRefunds/${AFFECTED[5].refund}`).delete(), /REFUND_MISSING:rfnd_TQSMs43Z4W4Ofz/],
      ['partial refund', () => db.doc(`registrationRefunds/${AFFECTED[0].refund}`).update({ amountPaise: 50 }), /REFUND_NOT_FULL:rfnd_TQSGKZY5aLVOcO/],
      ['pending moved', () => db.doc(`organizerRevenueWallets/${ORG}`).update({ pendingPaise: 24_600 }), /WALLET_pendingPaise_UNEXPECTED/],
      ['blocked row released', () => db.doc(`platformTransactions/${BLOCKED[0].tx}`).update({ releaseStatus: 'released' }), /BLOCKED_TX_RELEASE_STATUS_UNEXPECTED/],
      ['clawback already exists', () => db.doc(`walletClawbacks/clawback_${AFFECTED[1].tx}`).set({ organizerUid: ORG, status: 'open', outstandingAmountPaise: 100 }), /CLAWBACK_ALREADY_EXISTS/],
    ]
    for (const [label, mutate, code] of cases) {
      await wipe(); await seed(); await mutate()
      const before = await dump()
      const r = await cli(APPLY)
      expect(r.status, `${label}: ${r.out}`).toBe(1)
      expect(r.out, label).toContain('NOT APPLIED (nothing was written)')
      expect(r.out, label).toMatch(code)
      expect(changed(before, await dump()), label).toEqual([])
    }
  }, T)

  it('a successful apply writes EXACTLY the eight reviewed documents; a repeated apply is refused with zero writes', async () => {
    const before = await dump()
    const r = await cli(APPLY)
    expect(r.status, r.out).toBe(0)
    expect(r.out).toContain('APPLIED (emulator)')
    const after = await dump()
    expect(changed(before, after)).toEqual(REVIEWED_WRITES)
    const w = JSON.parse(after[`organizerRevenueWallets/${ORG}`]); delete w.updatedAt
    expect(w).toEqual({ ...JSON.parse(before[`organizerRevenueWallets/${ORG}`]), pendingPaise: 75_000 })
    const clawbacks = (await db.collection('walletClawbacks').where('organizerUid', '==', ORG).get()).docs.map(d => d.data())
    expect(clawbacks).toHaveLength(6)
    expect(clawbacks.reduce((s, c) => s + c.outstandingAmountPaise, 0)).toBe(50_500)
    expect(clawbacks.every(c => c.status === 'open' && c.recoveredAmountPaise === 0 && c.repairId === 'RD-FIN-505-2026-12')).toBe(true)
    // the blocked rows are NOT released by the repair
    for (const x of BLOCKED) expect(JSON.parse(after[`platformTransactions/${x.tx}`]).releaseStatus).toBe('pending')

    const again = await cli(APPLY)
    expect(again.status, again.out).toBe(1)
    expect(again.out).toContain('ALREADY_APPLIED')
    expect(changed(after, await dump())).toEqual([])
  }, T)

  it('two concurrent applies: exactly one succeeds, exactly eight documents are written', async () => {
    const before = await dump()
    const [a, b] = await Promise.all([cli(APPLY), cli(APPLY)])
    expect([a.status, b.status].sort(), `${a.out}\n---\n${b.out}`).toEqual([0, 1])
    expect(changed(before, await dump())).toEqual(REVIEWED_WRITES)
  }, T)
})
