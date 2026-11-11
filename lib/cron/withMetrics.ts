// Cron execution instrumentation wrapper (GA-5 S2). Server-only.
//
// Wraps a cron route's existing handler so EVERY run is recorded into
// operationsMetrics (via the existing recordCronExecution) — execution count,
// duration, last-run, last-success/failure — WITHOUT changing the handler's auth,
// body, or response shape. Reuse: it composes recordCronExecution, does not add a
// second metrics store. Unauthorized probes (401) are NOT recorded (they aren't a
// real run). Never throws for a metrics failure; a handler throw is still recorded
// as a failure and re-thrown.

import { NextRequest, NextResponse } from 'next/server'
import { recordCronExecution } from '@/lib/monitoring/cronMetrics'

// F-08 E — a handler may attach a small structured summary of its run (e.g. the effective sweep modes) to the response;
// it is recorded as operationsMetrics/{cron}.lastRunInfo. Never sent to the caller (kept beside the response, not in it).
const runInfo = new WeakMap<object, Record<string, unknown>>()
export function attachCronRunInfo(res: NextResponse, info: Record<string, unknown>): void { runInfo.set(res, info) }

export function withCronMetrics(
  cronName: string,
  handler: (req: NextRequest) => Promise<NextResponse>,
): (req: NextRequest) => Promise<NextResponse> {
  return async (req: NextRequest): Promise<NextResponse> => {
    const start = Date.now()
    try {
      const res = await handler(req)
      if (res.status !== 401) {
        const info = runInfo.get(res)
        void recordCronExecution(cronName, { ok: res.status < 400, durationMs: Date.now() - start, detail: `status=${res.status}`, ...(info ? { info } : {}) })
      }
      return res
    } catch (err) {
      void recordCronExecution(cronName, { ok: false, durationMs: Date.now() - start, detail: err instanceof Error ? err.message : 'error' })
      throw err
    }
  }
}
