// RD-CERT-GEN-SAFETY — the confirmation's credit wording, the running-job and result wording, and the route's order:
// counting (dryRun) happens before anything is written, and one run at a time is checked before and AT creation.
// Behaviour on real Firestore: tests/emulator/certificateGenerationSafety.emu.test.ts.

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { quoteView, GENERATION_IN_PROGRESS_MESSAGE } from '@/lib/certificates/generationConfirm'
import { certificateJobOutcome, jobFinishedText, runningJobRows } from '@/lib/certificates/jobOutcome'

const read = (p: string) => readFileSync(p, 'utf8')
const q = (o: Partial<Parameters<typeof quoteView>[0]> = {}) => ({ available: 10, selected: 10, alreadyIssued: 0, toGenerate: 10, exact: true, ...o })

describe('the confirmation, from the server count', () => {
  it('the example: 10 credits, 10 eligible, none issued ⇒ 10 to consume, 0 left, and the warning', () => {
    const v = quoteView(q())
    expect(v.rows).toEqual([
      ['Available credits', '10'], ['Eligible attendees selected', '10'], ['Already issued', '0'],
      ['Credits to consume', '10'], ['Remaining after generation', '0'],
    ])
    expect(v.message).toBe('Generating these certificates will consume 10 credits. Please review before continuing.')
    expect([v.consume, v.shortage, v.nothingNew]).toEqual([10, 0, false])
  })
  it('already issued people are excluded from what is consumed', () => {
    const v = quoteView(q({ selected: 12, alreadyIssued: 4, toGenerate: 8 }))
    expect(v.rows).toContainEqual(['Credits to consume', '8'])
    expect(v.rows).toContainEqual(['Remaining after generation', '2'])
    expect(v.message).toContain('consume 8 credits')
  })
  it('one credit reads in the singular', () => {
    expect(quoteView(q({ selected: 1, toGenerate: 1 })).message).toContain('consume 1 credit.')
  })
  it('a shortage shows available, requested and the shortage — never a silent partial run', () => {
    const v = quoteView(q({ available: 3, selected: 5, toGenerate: 5 }))
    expect(v.rows).toEqual([['Available credits', '3'], ['Eligible certificates requested', '5'], ['Already issued', '0'], ['Credit shortage', '2']])
    expect(v.message).toMatch(/^More certificate credits are required\. 5 new certificates are needed, but only 3 credits are available\. You can generate 3 now/)
    expect(quoteView(q({ available: 0, toGenerate: 2, selected: 2 })).message).toContain('no credits are available. Buy certificate credits')
  })
  it('nobody new: a clear message and nothing consumed', () => {
    const v = quoteView(q({ alreadyIssued: 10, toGenerate: 0 }))
    expect(v.nothingNew).toBe(true)
    expect(v.message).toBe('Everyone selected already has this certificate. No new certificates will be generated and no credits will be used.')
  })
  it('a large event says "about", and an unreadable balance is never shown as a number', () => {
    expect(quoteView(q({ exact: false, toGenerate: 0 })).nothingNew).toBe(false)
    expect(quoteView(q({ exact: false })).rows).toContainEqual(['Credits to consume', 'About 10'])
    const unknown = quoteView(q({ available: null }))
    expect(unknown.rows[0]).toEqual(['Available credits', 'Could not be read'])
    expect(unknown.rows.map(r => r[0])).not.toContain('Remaining after generation')
  })
})

describe('while it runs, and after', () => {
  const job = { status: 'processing' as const, counts: { total: 20, processed: 5, succeeded: 5, failed: 0 }, results: { created: 4, alreadyIssued: 1 } }
  it('status, progress, totals, issued, failed, remaining, credits used and the balance now', () => {
    expect(runningJobRows(job, 6)).toEqual([
      ['Status', 'Processing'], ['Progress', '25%'], ['Total selected', '20'], ['Successfully issued', '4'], ['Failed', '0'],
      ['Remaining', '15'], ['Credits consumed', '4'], ['Current available credits', '6'],
    ])
    expect(runningJobRows(job, undefined).at(-1)).toEqual(['Current available credits', 'Checking…'])
  })
  it('the result never says "Completed" when something failed or credits ran out', () => {
    const failed = { ...job, status: 'completed' as const, results: { created: 8, failed: 2, creditsReturned: 2, creditsRemaining: 2, alreadyIssued: 3 } }
    expect(jobFinishedText(failed)).toBe('Partly completed: 8 generated, 3 already issued or skipped, 2 failed. 8 credits consumed, 2 returned for failed certificates, 2 remaining.')
    const short = { ...job, status: 'completed' as const, limitToCredits: true, results: { created: 3, noCredits: 2, creditsRemaining: 0 } }
    expect(jobFinishedText(short)).toMatch(/^Generated as many as credits allowed: 3 generated, .* 2 not generated because no credits were left\. 3 credits consumed, 0 remaining\.$/)
    expect(certificateJobOutcome({ ...job, status: 'completed', results: { created: 0, noCredits: 5 } }).label).toBe('No certificates generated')
    expect(jobFinishedText({ ...job, status: 'completed', results: { created: 5, creditsRemaining: 1 } })).toMatch(/^Completed: 5 generated/)
  })
})

describe('the server route', () => {
  const route = read('app/api/organizer/events/[eventId]/certificates/jobs/route.ts')
  const at = (s: string) => { const i = route.indexOf(s); expect(i, s).toBeGreaterThan(-1); return i }
  it('refuses while a run is going, before counting or creating, and again atomically at creation', () => {
    expect(at('const running = await activeGenerationJob(eventId, auth.uid)')).toBeLessThan(at("if ((body as Record<string, unknown>)?.dryRun === true)"))
    expect(at('const made = await createGenerationJob(')).toBeGreaterThan(at('certificateJobCapacityDecision(capacity, needAtLeast, limitToCredits)'))
    expect(route).toContain('if (!made.created) return NextResponse.json(generationInProgressBody(made.job), { status: 409 })')
    expect(route).not.toMatch(/await createJob\(/)
  })
  it('counting writes nothing: it answers before a design version is captured, a type is checked or a job is made', () => {
    const dry = at("if ((body as Record<string, unknown>)?.dryRun === true)")
    expect(dry).toBeLessThan(at('await ensureTemplateVersion(template.templateId)'))
    expect(dry).toBeLessThan(at('findTypeConflict({'))
    // …and the disabled-certificates refusal still comes first, for the count too
    expect(at('if (certificatesSwitchedOff(settings))')).toBeLessThan(dry)
  })
  it('the lock is checked and the job created in ONE transaction', () => {
    const lock = read('lib/certificates/generationLock.ts')
    const tx = lock.slice(lock.indexOf('adminDb.runTransaction'), lock.indexOf('if (running) return'))
    expect(tx).toMatch(/tx\.get\(ref\)/)
    expect(tx).toMatch(/jobKernel\.txnCreateJob\(tx,/)
    expect(tx).toMatch(/tx\.set\(ref,/)
    expect(lock).not.toMatch(/reserveServiceUnits|consumed/)                               // it never touches credits
  })
  it('a single issue waits for a running job too', () => {
    const issue = read('app/api/organizer/events/[eventId]/certificates/issue/route.ts')
    expect(issue.indexOf('await activeGenerationJob(eventId, uid)')).toBeGreaterThan(issue.indexOf('if (certificatesSwitchedOff(settings))'))
  })
  it('design replacement is not a generation: its routes neither take the lock nor wait for it', () => {
    for (const p of ['regenerate', 'reissue']) expect(read(`app/api/organizer/events/[eventId]/certificates/${p}/route.ts`)).not.toContain('generationLock')
    expect(GENERATION_IN_PROGRESS_MESSAGE).toBe('Certificate generation is already in progress for this event. Please wait until the current process is complete before starting another generation.')
  })
  it('the Check-in screen shows the same count and follows a running job instead of failing', () => {
    const bar = read('app/(dashboard)/dashboard/check-in/operations/BulkActionBar.tsx')
    expect(bar).toContain('<CheckinCertificateQuote eventId={eventId} headers={headers} onGate={setCertGate} />')
    expect(bar).toContain("JSON.stringify({ scope: 'all', dryRun: true })")
    expect(bar).toMatch(/code === GENERATION_IN_PROGRESS_CODE\) \{\s*showToast\(data\.error \?\? .*'info'\)/)
    expect(bar).toContain('if (certsStarting.current) return; certsStarting.current = true')
  })
})

// RD-CERT-GEN-SAFETY corrections — the Check-in button, and the messages for a held or finishing run.
describe('corrections', () => {
  it('the organizer is told which kind of run holds the event', async () => {
    const { generationBusyMessage, GENERATION_STALLED_MESSAGE, GENERATION_FINISHING_MESSAGE } = await import('@/lib/certificates/generationConfirm')
    expect(generationBusyMessage({ status: 'processing' })).toBe(GENERATION_IN_PROGRESS_MESSAGE)
    expect(generationBusyMessage({ status: 'processing', stalled: true })).toBe(GENERATION_STALLED_MESSAGE)
    expect(generationBusyMessage({ status: 'cancelled' })).toBe(GENERATION_FINISHING_MESSAGE)
    expect(GENERATION_STALLED_MESSAGE).toMatch(/could not be resumed safely.*Certificates already generated are kept.*no credit is used twice.*Cancel the run.*contact support/)
    expect(runningJobRows({ status: 'processing', stalled: true, counts: { total: 3, processed: 0, succeeded: 0, failed: 0 } }, 3)[0]).toEqual(['Status', 'On hold — needs attention'])
  })
  it('Check-in: Generate waits for the server — disabled while counting and while a run holds the event, rechecked until it ends', () => {
    const bar = read('app/(dashboard)/dashboard/check-in/operations/BulkActionBar.tsx')
    expect(bar).toContain("disabled={confirm.certificates && certGate !== 'ready'}")
    expect(bar).toContain("setState({ running: data.error }); onGate('busy')")
    expect(bar).toContain('timer = setTimeout(() => void check(), RECHECK_MS)')
    expect(bar).toMatch(/setState\(\{ quote: res\.ok \? data\.quote \?\? null : null \}\); onGate\('ready'\)/)    // no job ⇒ normal
    expect(bar).toContain("(setCertGate('checking'), setConfirm({")                                               // each opening asks again
    expect(bar).toContain('return () => { on = false; if (timer) clearTimeout(timer) }')
  })
  it('recovery goes through the one processing entry point, and cancel keeps a working worker\'s lease', () => {
    const jobs = read('lib/certificates/jobs.ts')
    expect(jobs.indexOf("await claimTakeover(jobId) === 'stalled'")).toBeLessThan(jobs.indexOf('return runJobChunk(jobId, certificateJobStrategy(ctx)'))
    expect(read('app/api/organizer/events/[eventId]/certificates/jobs/[jobId]/cancel/route.ts')).toContain('await cancelGenerationJob(jobId)')
    const lock = read('lib/certificates/generationLock.ts')
    expect(read('lib/certificates/jobRecovery.ts')).toContain("if (!lease || lease > now) return 'proceed' as const")                              // a live lease is never touched
    expect(lock).not.toMatch(/lockedUntil: null[^\n]*working \?/)
    expect(read('components/certificates/hub/IssueBulkPanel.tsx')).toContain("if (result.reason === 'stalled') break")
  })
})
