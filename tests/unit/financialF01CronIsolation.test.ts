// F-01 final remediation · P2-3 — the registration-reconciliation cron runs the late stranded-capture pass LAST and
// isolated: when it fails, every credit / reversal / hold-closure / ledger drain still ran, and the run still answers.

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

const h = vi.hoisted(() => ({ calls: [] as string[], lateThrows: false }))
vi.mock('@/lib/cron/auth', () => ({ isAuthorizedCron: () => true, cronUnauthorized: () => new Response('no', { status: 401 }) }))
vi.mock('@/lib/monitoring/sentry', () => ({ captureFinancialError: () => undefined, flushMonitoring: async () => undefined }))
vi.mock('@/lib/monitoring/cronMetrics', () => ({ recordCronExecution: async () => undefined, recordCronStart: async () => undefined }))
vi.mock('@/lib/payments/registrationReconciliation', () => {
  const step = (name: string) => async () => { h.calls.push(name); return { name } }
  return {
    recoverCapturedPaymentIntents:     step('captureSweep'),
    retryPendingRegistrationFinancials: step('credits'),
    retryPendingRefundLedgerReversals:  step('reversals'),
    retryPendingRefundHoldClosures:     step('holdClosures'),
    recoverUncreditedRegistrations:     step('ledgerSweep'),
    recoverStrandedCaptures: async () => {
      h.calls.push('strandedCaptures')
      if (h.lateThrows) throw new Error('simulated late-pass failure')
      return { recovered: 0 }
    },
  }
})

const { GET } = await import('@/app/api/cron/registration-reconciliation/route')
const run = async () => { const r = await GET(new NextRequest('http://x/api/cron/registration-reconciliation')); return { status: r.status, body: await r.json() as Record<string, unknown> } }

beforeEach(() => { h.calls = []; h.lateThrows = false })

describe('P2-3 · cron ordering and isolation', () => {
  it('the late pass runs after every drain', async () => {
    const r = await run()
    expect(r.status).toBe(200)
    expect(h.calls).toEqual(['captureSweep', 'credits', 'reversals', 'holdClosures', 'ledgerSweep', 'strandedCaptures'])
  })
  it('a failing late pass stops nothing: every drain ran, the run answers 200 and reports the failure', async () => {
    h.lateThrows = true
    const r = await run()
    expect(r.status).toBe(200)
    expect(h.calls).toEqual(['captureSweep', 'credits', 'reversals', 'holdClosures', 'ledgerSweep', 'strandedCaptures'])
    // R-B — reported in its place with its status and error NAME (an error message is never echoed: it may carry a
    // gateway payload); the step's own record says the same
    expect(r.body.strandedCaptures).toEqual({ status: 'error', error: 'Error' })
    expect((r.body.steps as Record<string, { status: string }>).strandedCaptures.status).toBe('error')
    expect(r.body.credits).toEqual({ name: 'credits' })
  })
})
