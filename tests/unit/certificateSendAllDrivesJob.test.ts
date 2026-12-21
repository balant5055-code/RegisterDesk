// RD-CERT-EMAIL-DRIVE · "Send all not sent" must actually START the job.
//
// ═══ THE DEFECT THIS PINS ════════════════════════════════════════════════════
// `startJob` POSTed the job, set `Delivery started. It continues on the server — you can
// close this tab.`, and stopped. Nothing advanced the work. The only thing that could was
// the scheduled cron, observed in production at 20–56 minute gaps despite declaring a
// five-minute expression, because GitHub throttles scheduled workflows. So the button
// reported success and, for half an hour, sent nothing.
//
// It was invisible because the client layer had no way to drive delivery at all:
// `processJob` (generation) and `processZipJob` (export) existed, `processEmailJob` did not.
// The route it needed was already deployed and authorized with zero callers.
//
// Two properties are asserted, because either one alone would let the bug back:
//   1. the client CAN drive the job (the method exists and hits the existing route), and
//   2. the panel DOES drive it — on start, and on every poll tick.
//
// Plus the honesty rule: the success message may only appear once the process call has
// actually succeeded. Announcing delivery that has not begun is what hid this for so long.
//
// The API client runs for real against a stubbed fetch; the panel is read as TEXT — the
// idiom in certificateRegenerateUi.test.ts, since this repo runs Vitest in `node` with no
// jsdom. No network, no email, no job.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { makeCertApi } from '@/components/certificates/hub/api'

const read = (p: string) => readFileSync(resolve(process.cwd(), p), 'utf8')

/** Strips comments so the explanatory notes in these files are not false positives. */
const code = (src: string) => src
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/^\s*\/\/.*$/gm, '')

const PANEL = code(read('components/certificates/hub/RecipientsPanel.tsx'))
const API   = code(read('components/certificates/hub/api.ts'))

// A fictional event — a production id in a fixture invites copy-paste into source.
const EVENT = 'harbour-half-marathon-2026'
const JOB   = 'JOB-TESTONLY000000000000'

interface Call { url: string; init?: RequestInit }
const calls: Call[] = []

beforeEach(() => {
  calls.length = 0
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    calls.push({ url, init })
    return {
      ok: true,
      status: 200,
      json: async () => ({
        result: { done: false, status: 'processing', processed: 2 },
        job: { jobId: JOB, status: 'processing', counts: { total: 2, processed: 2, succeeded: 2, failed: 0 }, needsReview: 0, error: null },
      }),
    } as unknown as Response
  })
})
afterEach(() => { vi.unstubAllGlobals() })

// ─── 1 · the client can drive delivery at all ────────────────────────────────

describe('api.processEmailJob', () => {
  it('exists — the gap that made the bug unreachable from the UI', () => {
    const api = makeCertApi(EVENT, 'tok') as Record<string, unknown>
    expect(typeof api.processEmailJob).toBe('function')
  })

  it('POSTs to the EXISTING process route — no new endpoint is invented', async () => {
    const api = makeCertApi(EVENT, 'tok')
    await api.processEmailJob(JOB)

    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe(
      `/api/organizer/events/${EVENT}/certificates/email-jobs/${JOB}/process`)
    expect(calls[0].init?.method).toBe('POST')
  })

  it('carries the organizer bearer token', async () => {
    const api = makeCertApi(EVENT, 'tok')
    await api.processEmailJob(JOB)
    const headers = calls[0].init?.headers as Record<string, string>
    expect(headers.Authorization).toBe('Bearer tok')
  })

  it('returns the route\'s result + job summary', async () => {
    const api = makeCertApi(EVENT, 'tok')
    const r = await api.processEmailJob(JOB)
    expect(r.result.processed).toBe(2)
    expect(r.job?.status).toBe('processing')
  })

  it('sits alongside the other two job drivers, not instead of them', () => {
    const api = makeCertApi(EVENT, 'tok') as Record<string, unknown>
    expect(typeof api.processJob).toBe('function')      // generation
    expect(typeof api.processZipJob).toBe('function')   // export
  })
})

// ─── 2 · the panel actually drives it ────────────────────────────────────────

// CERT-P4 — a delivery is started only by confirming its review (DeliverDialog → POST …/delivery). The panel then
// drives the job it was given, exactly as before, with the cron as the guarantee.
describe('a confirmed delivery is driven from the page', () => {
  const DIALOG = code(read('components/certificates/hub/DeliverDialog.tsx'))
  it('the dialog starts exactly one delivery, with the numbers it showed and one key for as long as it is open', () => {
    expect(DIALOG.match(/api\.startDelivery\(/g)).toHaveLength(1)
    expect(DIALOG).toContain('confirm: { email: plan.email.toSend, whatsapp: plan.whatsapp.toSend }, requestKey')
    expect(DIALOG).toContain('const [requestKey] = useState(() => crypto.randomUUID())')
    expect(DIALOG).toContain('if (!plan || started.current) return')
  })
  it('the panel never creates a job and never reaches past the API client', () => {
    expect(PANEL).not.toMatch(/createEmailJob|startDelivery|emailCertificate\(/)
    for (const forbidden of ['firebase-admin', 'processEmailJobChunk', 'lib/certificates/email']) expect(PANEL, forbidden).not.toContain(forbidden)
  })
  it('processes, then GETs — the UI trusts the job document', () => {
    const tick = PANEL.slice(PANEL.indexOf('const tick = async'), PANEL.indexOf('void tick()'))
    expect(tick.indexOf('api.processEmailJob(jobId)')).toBeGreaterThan(-1)
    expect(tick.indexOf('api.getEmailJob(jobId)')).toBeGreaterThan(tick.indexOf('api.processEmailJob(jobId)'))
  })
  it('the process call is best-effort, and only ONE chunk is in flight at a time', () => {
    expect(PANEL).toContain('api.processEmailJob(jobId).catch(() => {})')
    const tick = PANEL.slice(PANEL.indexOf('const tick = async'), PANEL.indexOf('void tick()'))
    expect(tick).toContain('if (!live || drivingRef.current) return')
    expect(tick).toContain('drivingRef.current = true')
    expect(tick).toContain('drivingRef.current = false')
  })
  it('it drives only a running delivery, and stops at a terminal status', () => {
    expect(PANEL).toContain('const jobId = job && jobActive(job) ? job.jobId : null')
    expect(PANEL).toContain('if (!jobId) return')
    expect(PANEL).toContain('clearInterval(timer)')
  })
  it('the cron driver remains the server-side guarantee', () => {
    const cron = read('app/api/cron/certificate-email-jobs/route.ts')
    expect(cron).toContain('processEmailJobChunk')
    expect(cron).toContain('listActiveEmailJobs')
  })
  it('the process route was reused, not replaced', () => {
    expect(API).toContain('/process')
    const route = read('app/api/organizer/events/[eventId]/certificates/email-jobs/[jobId]/process/route.ts')
    expect(route).toContain("authorizeWorkspace(req, 'certificates')")
    expect(route).toContain('processEmailJobChunk(jobId)')
  })
  it('the unconfirmed job creation is gone from the API', () => {
    expect(read('app/api/organizer/events/[eventId]/certificates/email-jobs/route.ts')).not.toMatch(/export async function POST/)
    expect(API).not.toContain('createEmailJob')
  })
})
