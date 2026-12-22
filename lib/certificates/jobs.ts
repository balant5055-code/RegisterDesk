// Bulk certificate job processor — server-only.
// Drives a `certificateJobs` job to completion one leased, cursor-paged chunk at
// a time. REUSES the Phase 5 generation engine (generateCertificate) for every
// certificate — there is no second generation path. Designed to scale to 50,000+
// attendees and to resume after interruption from the persisted cursor.

import { FieldPath, FieldValue } from 'firebase-admin/firestore'
import { adminDb }   from '@/lib/firebase/admin'
import { recordTemplateUsage, getSettings, CertificateIneligibleError } from './firestore'
import { generateCertificate, loadRenderAssets, missingPlacedImages, creditWasReturned, CertificateInProgressError, CertificateAllowanceExhaustedError } from './generate'
import { pinnedJobTemplate, getTemplateVersion, frozenTemplate } from './templateVersions'
import { programFor } from './programs'
import { certificateExclusion, EVENT_CANCELLED_MESSAGE } from './eligibility'
import { EventCancelledError, isEventCancelled } from './eventGate'
import { templateDesignIssues } from './templateValidation'
import { CertificateImageError } from './render'
import { CertificateTextError } from './certificateText'
import { readCertificateCapacity } from './capacity'
import { certificatesSwitchedOff, CERTIFICATES_SWITCHED_OFF_MESSAGE } from './types'
import type { RenderAssets } from './generate'
import { notifyCertificateJobComplete } from '@/lib/notifications/inbox/notify'
import { isServiceRestricted, ServiceRestrictedError } from '@/lib/events/serviceRestrictionGate'
import { SERVICE_RESTRICTED_MESSAGE } from '@/lib/events/serviceRestrictions'
import { runJobChunk } from '@/lib/jobs/runner'
import { claimTakeover } from './jobRecovery'
import { captureError } from '@/lib/monitoring/sentry'
import type { JobStrategy } from '@/lib/jobs/runner'
import {
  COLLECTIONS,
  BULK_PAGE_SIZE,
  BULK_TIME_BUDGET_MS,
  BULK_LEASE_MS,
  BULK_CONCURRENCY,
} from './constants'
import { buildAssignmentContext, evaluateRule } from './assignment'
import type { CertificateJob, CertificateJobFailure, CertificateJobResults, CertificateTemplateDoc, CertificateType } from './types'
import type { RegistrationDocument } from '@/lib/registrations/types'
// RD-RACEOPS-01 (D3): supplies the race values for {{distance}}/{{finishTime}}/{{position}}.
import { resolveCertificateRaceResult } from '@/features/race-operations/services/certificateResults'
import { resolveOwnedEventSlug } from '@/lib/events/liveEventRef'
import { memberCertificateTargets, memberCertificateInput, certificateTargetsOfBooking, teamAwareCertificateTargets } from './memberCertificates'
import { isTeamMembersV2Enabled } from '@/lib/registrations/teamMembers'
import type { GenerateContextInput } from './generate'

// Event-level fields resolved once per process() call from the event draft.
export interface JobEventContext {
  eventSlug:     string
  eventName:     string
  eventDate:     string
  eventLocation: string
  organizerName: string
}

export interface ProcessResult {
  done:        boolean                 // job reached a terminal state
  status:      CertificateJob['status']
  processed:   number                  // certificates handled THIS call
  reason?:     'busy' | 'completed' | 'cancelled' | 'not_found' | 'stalled'   // stalled: held, not resumed (generationLock)
}

/** `missing` — an explicitly chosen id that no longer exists: still counted, as not eligible. */
type Reg = RegistrationDocument & { id: string; missing?: true }

/** How many failed participants a job keeps by name and reason. The totals are always complete. */
export const JOB_FAILURE_SAMPLE = 50

function fmtDate(iso: string | null): string {
  if (!iso) return ''
  const d = new Date(iso)
  return Number.isNaN(d.getTime())
    ? ''
    : d.toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric' })
}

/**
 * Loads the event draft and resolves the event-level context shared by every
 * certificate in a job. Also doubles as the ownership check (the draft only
 * exists under its owner's user document).
 */
export async function loadEventContext(
  organizerUid: string,
  eventId: string,
): Promise<{ ok: true; ctx: JobEventContext } | { ok: false; code: 'not_found' | 'not_published' }> {
  const draftSnap = await adminDb.doc(`users/${organizerUid}/eventDrafts/${eventId}`).get()
  if (!draftSnap.exists) return { ok: false, code: 'not_found' }

  const draft   = draftSnap.data() as Record<string, unknown>
  const details = (draft.eventDetails as Record<string, unknown>) ?? {}
  const info    = (details.info     as Record<string, unknown>) ?? {}
  const sched   = (details.schedule as Record<string, unknown>) ?? {}

  // RD-CE-FIX C1 · only a slug the live document proves is THIS workspace's event for THIS draft.
  const eventSlug = (await resolveOwnedEventSlug(organizerUid, eventId, draft)) ?? ''
  if (!eventSlug) return { ok: false, code: 'not_published' }

  return {
    ok: true,
    ctx: {
      eventSlug,
      eventName:     typeof info.name === 'string' ? info.name : 'Event',
      eventDate:     fmtDate(typeof sched.startDate === 'string' ? sched.startDate : null),
      eventLocation: [info.location, info.venue, info.city].find(v => typeof v === 'string') as string ?? '',
      organizerName: [info.organizerName, draft.organizerName].find(v => typeof v === 'string') as string ?? '',
    },
  }
}

// ── Cursor-paged registration fetch ────────────────────────────────────────────

/**
 * Fetches the next page of registrations after `cursor`.
 *  - single/selected: pages through the job's explicit registrationIds array.
 *  - checked_in/all:  queries confirmed registrations ordered by document id.
 */
async function fetchPage(
  job: CertificateJob,
  ctx: JobEventContext,
  cursor: string | null,
  limit: number,
): Promise<{ regs: Reg[]; nextCursor: string | null; hasMore: boolean }> {
  if (job.scope === 'single' || job.scope === 'selected') {
    const ids = job.registrationIds ?? []
    const start = cursor ? ids.indexOf(cursor) + 1 : 0
    const slice = ids.slice(start, start + limit)
    if (slice.length === 0) return { regs: [], nextCursor: cursor, hasMore: false }

    const refs  = slice.map(id => adminDb.collection('registrations').doc(id))
    const snaps = await adminDb.getAll(...refs)
    const regs: Reg[] = snaps
      .map(s => (s.exists ? { ...(s.data() as RegistrationDocument), id: s.id } : { id: s.id, missing: true } as Reg))

    return {
      regs,
      nextCursor: slice[slice.length - 1],
      hasMore:    start + limit < ids.length,
    }
  }

  // Query scopes — confirmed registrations, ordered by document id for stable paging.
  let q = adminDb
    .collection('registrations')
    .where('organizerUid', '==', job.organizerUid)
    .where('eventSlug',    '==', ctx.eventSlug)
    .where('status',       '==', 'confirmed')
  // Final-audit H1 — with teamMembersV2 on, a member-model team whose booking is NOT (yet) checked in can still have
  // members who attended (a partly attended team). The 'checked_in' scope then pages every confirmed booking and keeps
  // those that yield at least one certificate (certificateTargetsOfBooking — an individual still only when checked in).
  // Flag off: the query is exactly as before.
  const membersOn = job.scope === 'checked_in' && await isTeamMembersV2Enabled()
  if (job.scope === 'checked_in' && !membersOn) q = q.where('checkedIn', '==', true)
  q = q.orderBy(FieldPath.documentId())
  if (cursor) q = q.startAfter(cursor)
  q = q.limit(limit)

  const snap = await q.get()
  const rawRegs: Reg[] = snap.docs.map(d => ({ ...(d.data() as RegistrationDocument), id: d.id }))
  const scoped = membersOn
    ? rawRegs.filter(r => certificateTargetsOfBooking(r as unknown as Record<string, unknown>, 'checked_in', true) > 0)
    : rawRegs
  // "Generate by program" (GA-6 S3): keep the cursor on the last FETCHED doc (stable
  // paging) but only PROCESS participants matching the program filter — O(1) each.
  const regs = job.assignmentFilter
    ? scoped.filter(r => evaluateRule(job.assignmentFilter!, buildAssignmentContext(r))
        // First match wins, here too: someone an earlier rule takes is not part of this program.
        && (!job.programs || programFor(job.programs.rules, r, { templateId: '', certificateType: job.certificateType }, id => !!job.programs!.versions[id]).matchedRuleId === job.assignmentFilter!.id))
    : scoped
  return {
    regs,
    nextCursor: rawRegs.length ? rawRegs[rawRegs.length - 1].id : cursor,
    hasMore:    snap.size === limit,
  }
}

/** What a certificate for this registration says, from the registration and the event as they are now. */
export async function participantInput(
  reg: RegistrationDocument & { id: string }, owner: { eventId: string; organizerUid: string }, ctx: JobEventContext,
): Promise<GenerateContextInput> {
  // RD-RACEOPS-01 (approved decision D3): resolve the published race result so
  // {{distance}}/{{finishTime}}/{{position}} render real values instead of blanks. Reads the
  // PUBLISHED Official Snapshot only, returns empty strings when there are no published
  // results, and never throws — so a non-race event's certificates are unchanged.
  const raceResult = await resolveCertificateRaceResult({
    eventSlug: ctx.eventSlug,
    passId:    reg.passId,
    bibNumber: reg.bibNumber,
  })
  return {
    eventId:        owner.eventId,
    eventSlug:      ctx.eventSlug,
    organizerUid:   owner.organizerUid,
    eventName:      ctx.eventName,
    eventDate:      ctx.eventDate,
    eventLocation:  ctx.eventLocation,
    organizerName:  ctx.organizerName,
    registrationId: reg.id,
    attendeeName:   reg.attendee.name,
    attendeeEmail:  reg.attendee.email,
    ticketCode:     reg.ticketCode ?? '',
    passName:       reg.passName ?? '',
    bibNumber:      reg.bibNumber ?? '',
    distance:       raceResult.distance,
    finishTime:     raceResult.finishTime,
    position:       raceResult.position,
    category:       reg.bibCategory ?? '',
    // RD-CERT-PHOTO-01 — the registration is ALREADY loaded here, so passing the key
    // costs no extra read. Undefined for attendees without a photo, which renders
    // exactly as before. No N+1: the photo BYTES are fetched inside generateCertificate,
    // and only when the template actually places an attendeePhoto element.
    attendeePhotoKey: reg.attendeePhotoKey,
  }
}

// ── Per-registration generation (reuses the Phase 5 engine) ─────────────────────

async function generateForReg(
  reg: Reg,
  job: CertificateJob,
  ctx: JobEventContext,
  designFor: CertJobContext['designFor'],
  recordFailure: (f: CertificateJobFailure) => Promise<void>,
): Promise<ItemOutcome> {
  const notEligible: ItemOutcome = { ok: true, skipped: true, tally: { notEligible: 1 } }
  // Explicit-id scopes may include registrations that don't belong / aren't confirmed.
  if (reg.missing || reg.organizerUid !== job.organizerUid || reg.eventSlug !== ctx.eventSlug) return notEligible
  if (certificateExclusion(reg)) return notEligible

  // One entry per CERTIFICATE (a team booking has several): each is counted, and one failing does not stop the others.
  const tally: Partial<Record<keyof CertificateJobResults, number>> = {}
  const add = (k: keyof CertificateJobResults) => { tally[k] = (tally[k] ?? 0) + 1 }
  let error: string | undefined

  const attempt = async (name: string, make: () => ReturnType<typeof generateCertificate>): Promise<void> => {
    try {
      const r = await make()
      // `jobId` is this job's: made by this job on a page that was interrupted before it was counted.
      if (r.created || r.certificate.jobId === job.jobId) add('created')
      else add(r.certificate.status === 'revoked' ? 'alreadyRevoked' : 'alreadyIssued')
    } catch (err) {
      if (err instanceof CertificateIneligibleError) { add('notEligible'); return }
      if (err instanceof CertificateAllowanceExhaustedError) {
        // RD-COMMS-P1 — no certificate capacity left: an organizer action (License & Services), not a fault.
        add('noCredits'); error = err.message
        return
      }
      add('failed')
      if (creditWasReturned(err)) add('creditsReturned')
      if (err instanceof CertificateInProgressError) {
        // Transient concurrency race — not an anomaly, don't alert.
        error = 'Another run was generating this certificate at the same moment. Run again to check.'
      } else if (err instanceof ServiceRestrictedError || err instanceof EventCancelledError || err instanceof CertificateTextError || err instanceof CertificateImageError) {
        error = err.message   // a decision, or something the organizer can correct — not a fault
      } else {
        // Genuine per-item generation failure — alert, but never fail the whole job.
        captureError(err, { scope: 'certificate_bulk_item', area: 'certificate', jobId: job.jobId, registrationId: reg.id })
        error = 'The certificate could not be produced. Run again to retry it.'
      }
      await recordFailure({ registrationId: reg.id, name, reason: error })
    }
  }

  try {
    const baseInput = await participantInput(reg, job, ctx)
    const { certificateType, template, prefetched } = await designFor(reg)
    const issue = (input: GenerateContextInput) => generateCertificate({
      input,
      certificateType,
      source:          'bulk',
      template,
      jobId:           job.jobId,
      issuedBy:        job.createdBy,   // attribute bulk certs to the operator who created the job
      email:           false,   // the job decides emailing (below), not the engine
      prefetched,               // template + assets fetched once per chunk (R-5)
    })
    // Team Registration 2.0 · Phase 7 — a member-model booking: one certificate PER MEMBER (each idempotent per
    // member), and in the checked_in scope only the members who themselves attended. Otherwise exactly as before.
    const targets = await memberCertificateTargets(reg.id, reg, { requireAttendance: job.scope === 'checked_in' })
    if (targets === null) {
      await attempt(baseInput.attendeeName, () => issue(baseInput))
    } else if (targets.length === 0) {
      return notEligible   // a team with nobody who qualifies (left the team, or did not attend)
    } else {
      for (const t of targets) await attempt(t.name, () => issue(memberCertificateInput(baseInput, t)))
    }

    // RD-CERT-EMAIL-BULK — GENERATION NO LONGER SENDS EMAIL.
    //
    // This used to call emailCertificate here when job.autoEmail was set. Delivery is now
    // its own job (certificateEmailJobs), for three reasons this loop could not solve:
    // an unbounded provider wait was charged to the generation budget; a delivery failure
    // was invisible in a job whose counts describe certificates created; and there was no
    // way to retry only the sends that failed without regenerating certificates.
    //
    // `job.autoEmail` is retained on the document for backward compatibility with jobs
    // already in flight, and is deliberately no longer read.

    // `counts` is per registration: failed when any of its certificates is missing, succeeded only when a NEW one was
    // made, otherwise skipped — an existing certificate is not a success of this run.
    const missing = (tally.failed ?? 0) + (tally.noCredits ?? 0)
    if (missing) return { ok: false, error, tally }
    return { ok: true, ...(tally.created ? {} : { skipped: true }), tally }
  } catch (err) {
    // Something around the certificates failed (reading the team, for example).
    captureError(err, { scope: 'certificate_bulk_item', area: 'certificate', jobId: job.jobId, registrationId: reg.id })
    add('failed')
    return { ok: false, error: 'The certificate could not be produced. Run again to retry it.', tally }
  }
}

interface ItemOutcome { ok: boolean; error?: string; skipped?: boolean; tally: Partial<Record<keyof CertificateJobResults, number>> }

// ── Public entry point ──────────────────────────────────────────────────────────

/**
 * Processes one chunk of a job (multiple committed pages, bounded by a wall-clock
 * budget), then returns. Safe to call repeatedly — each call resumes from the
 * persisted cursor, so an interrupted job continues rather than restarting.
 */
// Per-chunk context the certificate strategy resolves once (event fields + the
// template and its prefetched render assets, reused across the whole chunk — R-5).
interface CertJobContext {
  event:      JobEventContext
  template:   CertificateTemplateDoc
  /** This participant's design and type: their program's, or the job's own. */
  designFor:  (reg: Reg) => Promise<{ certificateType: CertificateType; template: CertificateTemplateDoc; prefetched: RenderAssets }>
  recordFailure: (f: CertificateJobFailure) => Promise<void>
}

/** Keeps the first failures on the job, by name and reason. Best-effort; the same failure is never added twice. */
function failureRecorder(job: CertificateJob): CertJobContext['recordFailure'] {
  let room = JOB_FAILURE_SAMPLE - (job.failures?.length ?? 0)
  return async f => {
    if (room-- <= 0) return
    await adminDb.collection(COLLECTIONS.JOBS).doc(job.jobId).update({ failures: FieldValue.arrayUnion(f) }).catch(() => undefined)
  }
}

/**
 * The certificate half of a bulk job: WHAT to fetch and WHAT to do per attendee.
 * The generic runner (lib/jobs/runner) supplies leasing, chunking, committing,
 * cancellation and budgeting. `eventCtx` is resolved by the caller (loadEventContext)
 * and closed over here, exactly as before.
 */
function certificateJobStrategy(eventCtx: JobEventContext): JobStrategy<CertificateJob, CertJobContext, Reg> {
  // Checked before every page. Restricted by RegisterDesk (RD-E360-P5) or switched off by the organizer while the job was
  // running: it stops there. What was issued stays; a new run later skips it and makes the rest.
  const stopReason = async (job: CertificateJob): Promise<string | null> => {
    const [restricted, cancelled, settings] = await Promise.all([isServiceRestricted(eventCtx.eventSlug, 'certificates'), isEventCancelled(eventCtx.eventSlug), getSettings(job.eventId)])
    return restricted ? SERVICE_RESTRICTED_MESSAGE.certificates : cancelled ? EVENT_CANCELLED_MESSAGE : certificatesSwitchedOff(settings) ? CERTIFICATES_SWITCHED_OFF_MESSAGE : null
  }
  return {
    stopReason,
    async loadContext(job) {
      const stop = await stopReason(job)
      if (stop) return { ok: false, error: stop }
      // The design fixed when the job was created. Every chunk uses that version, whatever is edited meanwhile.
      const template = await pinnedJobTemplate(job)
      if (!template) return { ok: false, error: 'Active certificate template not found' }
      const issues = templateDesignIssues(template)
      if (issues.length) return { ok: false, error: issues.join(' ') }
      // Fetch the template + its layout image assets ONCE per chunk (R-5).
      let prefetched: RenderAssets
      try {
        prefetched = await loadRenderAssets(template)
      } catch {
        return { ok: false, error: 'Failed to fetch certificate template file' }
      }
      const missing = missingPlacedImages(template.layout, prefetched.assets)
      if (missing.length) return { ok: false, error: new CertificateImageError(missing[0], 'missing').message }
      // A program's design is loaded the first time someone needs it, once per chunk.
      const own = { certificateType: job.certificateType, template, prefetched }
      const loaded = new Map<string, Promise<{ template: CertificateTemplateDoc; prefetched: RenderAssets }>>()
      const load = async (versionId: string) => {
        const v = await getTemplateVersion(versionId)
        if (!v) throw new Error(`certificate program design ${versionId} is missing`)
        const t = frozenTemplate(v)
        return { template: t, prefetched: await loadRenderAssets(t) }
      }
      const designFor: CertJobContext['designFor'] = async reg => {
        const versions = job.programs?.versions ?? {}
        const p = programFor(job.programs?.rules, reg, { templateId: template.templateId, certificateType: job.certificateType }, id => !!versions[id])
        if (!p.matchedRuleId) return own
        const versionId = versions[p.templateId]
        if (versionId === template.versionId) return { ...own, certificateType: p.certificateType }
        let design = loaded.get(versionId)
        if (!design) loaded.set(versionId, design = load(versionId))
        try { return { certificateType: p.certificateType, ...await design } }
        catch (err) { loaded.delete(versionId); throw err }   // a passing storage fault is tried again for the next participant
      }
      return { ok: true, ctx: { event: eventCtx, template, designFor, recordFailure: failureRecorder(job) } }
    },
    async fetchPage(job, ctx, cursor, limit) {
      const { regs, nextCursor, hasMore } = await fetchPage(job, ctx.event, cursor, limit)
      return { items: regs, nextCursor, hasMore }
    },
    processItem(reg, job, ctx) {
      return generateForReg(reg, job, ctx.event, ctx.designFor, ctx.recordFailure)
    },
    async onComplete(job, ctx) {   // the runner awaits this hook (lib/jobs/runner.ts)
      // RD-CERT-SCALE P2-4 — ONE usage write for the whole job, replacing one per
      // certificate. Same meaning (`usageCount` = certificates generated from this
      // template), ~10,000× fewer writes to a single hot document at 10k scale.
      // Fire-and-forget: generation must never depend on an analytics update.
      const r = job.results ?? {}
      void recordTemplateUsage(ctx.template.templateId, r.created ?? 0)

      // What was left when this run ended, kept with its result (later purchases do not change it). Best-effort.
      await readCertificateCapacity(job.eventId)
        .then(c => adminDb.collection(COLLECTIONS.JOBS).doc(job.jobId).update({ 'results.creditsRemaining': c.available }))
        .catch(() => undefined)

      // H.4.3: record the terminal job once in the organizer inbox (final counts).
      // Best-effort — never affects job processing.
      // RD-SRCH-NTF WP2 · CP2 — awaited, not detached: writeNotification never throws, and a void write is lost if the instance freezes.
      await notifyCertificateJobComplete({
        workspaceUid: job.organizerUid,
        jobId:        job.jobId,
        eventId:      job.eventId,
        eventName:    ctx.event.eventName,
        issued:       r.created ?? 0,
        failed:       (r.failed ?? 0) + (r.noCredits ?? 0),
        alreadyIssued: (r.alreadyIssued ?? 0) + (r.alreadyRevoked ?? 0),
      })
    },
  }
}

export async function processJobChunk(
  jobId: string,
  ctx: JobEventContext,
): Promise<ProcessResult> {
  // A run whose worker stopped is taken over here, and recorded; one that keeps stopping at the same point is held.
  if (await claimTakeover(jobId) === 'stalled') return { done: false, status: 'processing', processed: 0, reason: 'stalled' }
  return runJobChunk(jobId, certificateJobStrategy(ctx), {
    collection:  COLLECTIONS.JOBS,
    pageSize:    BULK_PAGE_SIZE,
    budgetMs:    BULK_TIME_BUDGET_MS,
    leaseMs:     BULK_LEASE_MS,
    concurrency: BULK_CONCURRENCY,   // GA-7C S2: bounded intra-page parallelism
    // RD-CERT-SCALE-01 — the certificate cron now chains itself the moment a chunk yields,
    // so the yielding worker hands the lease over instead of holding it for another full
    // BULK_LEASE_MS (120s). Without this the successor always loses the race and issuance
    // runs at one 45s chunk per 5-minute tick — a 15% duty cycle that cannot finish 10,000
    // certificates unattended, and that silently depends on an organizer keeping the
    // dashboard open to go faster.
    //
    // Identical opt-in to the broadcast runners, on the same hardened kernel: `yieldingNow`
    // is the single decision controlling both release and loop exit (D1), and a commit with
    // `expectedLeaseTag === 0` is fenced before any mutation (D2). Nothing else about the
    // chunk changes — page size, concurrency, budget, lease, cursor semantics and fencing
    // are untouched.
    releaseLeaseOnHandoff: true,
    // A stopped run stays stopped: switching certificates on again, or a browser tab still polling it, never restarts it.
    failedIsTerminal: true,
  })
}

/** Counts how many registrations a query-scope job will target (for `total`). */
export async function countScopeTotal(
  organizerUid: string,
  eventSlug: string,
  scope: CertificateJob['scope'],
): Promise<number> {
  let q = adminDb
    .collection('registrations')
    .where('organizerUid', '==', organizerUid)
    .where('eventSlug',    '==', eventSlug)
    .where('status',       '==', 'confirmed')
  // Final-audit H1 — team-aware (one per eligible member) whenever it can be counted; else the booking count, as before.
  if (scope === 'checked_in' || scope === 'all') {
    const team = await teamAwareCertificateTargets(organizerUid, eventSlug, scope)
    if (team) return team.targets
  }
  if (scope === 'checked_in') q = q.where('checkedIn', '==', true)
  const agg = await q.count().get()
  return agg.data().count
}
