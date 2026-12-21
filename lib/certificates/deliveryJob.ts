// A delivery the organizer confirmed. Server-only.
//
// Reviewing (`planDelivery`) only reads. Confirming (`startDelivery`) counts everything again, refuses when the numbers
// are no longer the ones on the confirmation, stores exactly which certificates get which message, and creates ONE job.
// The job (./emailJobs) works through that stored list, so a certificate generated later is never swept in, and a page
// that is replayed finds each certificate already taken by this job.
//
// The same confirmation sent twice (a double click, a retried request, two tabs) is the same job: its id is derived
// from the key the confirmation was opened with. An event runs one delivery at a time.

import { createHash, randomBytes } from 'crypto'
import { FieldValue } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { txnCreateJob } from '@/lib/jobs/kernel'
import { getCommunicationConfig } from '@/lib/communications/resolveCommunicationConfig'
import { isMetaConfigured } from '@/lib/whatsapp'
import { isWhatsAppCategoryOff } from '@/lib/whatsapp/notificationPreferences'
import { isServiceRestricted } from '@/lib/events/serviceRestrictionGate'
import { draftIdForEventSlug, readServiceAllowances, spendableUnits } from '@/lib/licensing/serviceAllowanceLedger'
import { resolveEventEmailProvider } from '@/lib/email/resolveEventProvider'
import { notificationEngine, NotificationChannel } from '@/lib/notifications'
import { COLLECTIONS } from './constants'
import { certificateEmailsDisabled, getCertificatesByIds, getSettings } from './firestore'
import { getEmailJob } from './emailJobsStore'
import { eachCertificateBatch, loadDeliveries, type QueuedChannels } from './deliveryRecipients'
import {
  channelUsable, emptyPlan, MAX_DELIVERY_TARGETS, planCertificate,
  type DeliveryChannelsStatus, type DeliveryOptions, type DeliveryPlan, type DeliveryTargetIntents,
} from './delivery'
import { CERTIFICATE_SCHEMA_VERSION, type Certificate, type CertificateEmailJob } from './types'

/** Which certificates: everything the event has, or exactly these. */
export type DeliveryScope = { kind: 'all' } | { kind: 'ids'; ids: string[] }

export interface DeliveryTarget { id: string; intents: DeliveryTargetIntents }

// ─── The channels, as they are now ───────────────────────────────────────────

const problemOf = (checks: [boolean, string][]): string | null => checks.find(([bad]) => bad)?.[1] ?? null

export async function deliveryChannels(organizerUid: string, eventId: string, eventSlug: string | null): Promise<DeliveryChannelsStatus> {
  const [settings, owner, comm, event, emailRestricted, chatRestricted] = await Promise.all([
    getSettings(eventId), adminDb.collection('users').doc(organizerUid).get(), getCommunicationConfig(),
    eventSlug ? adminDb.collection('events').doc(eventSlug).get() : Promise.resolve(null),
    isServiceRestricted(eventSlug, 'email'), isServiceRestricted(eventSlug, 'whatsapp'),
  ])
  const live = event?.exists && event.get('uid') === organizerUid ? event.data() as { pricing?: { whatsappEnabled?: unknown } } : null
  const notLive = 'The event is not published, so recipients could not open their certificate page.'
  const provider = eventSlug ? await resolveEventEmailProvider(eventSlug).catch(() => undefined) : undefined
  const ledgerId = eventSlug && live ? await draftIdForEventSlug(eventSlug).catch(() => null) : null
  const remaining = !live ? null : ledgerId
    ? await readServiceAllowances(ledgerId).then(l => spendableUnits(l, 'whatsapp')).catch(() => null) : 0
  return {
    email: {
      on: settings?.delivery?.email !== false,
      problem: problemOf([
        [!live, notLive],
        [certificateEmailsDisabled(owner.exists ? owner.get('communications') : undefined), 'Certificate emails are turned off in your account’s communication settings.'],
        [emailRestricted, 'RegisterDesk has restricted email for this event.'],
        [!comm.email.enabled || !notificationEngine.isAvailable(NotificationChannel.EMAIL, provider), 'Email is not available on RegisterDesk right now.'],
      ]),
    },
    whatsapp: {
      on: !!live && !isWhatsAppCategoryOff(live, 'certificateReady'),
      remaining,
      problem: problemOf([
        [!live, notLive],
        [live?.pricing?.whatsappEnabled !== true, 'WhatsApp is not enabled for this event.'],
        [chatRestricted, 'RegisterDesk has restricted WhatsApp for this event.'],
        [!comm.whatsapp.enabled || !isMetaConfigured(), 'WhatsApp is not available on RegisterDesk right now.'],
      ]),
    },
  }
}

// ─── The running delivery ────────────────────────────────────────────────────

const TARGETS_PER_DOC = 2000
const targetsRef = (set: string, n: number) => adminDb.collection(COLLECTIONS.DELIVERY_TARGETS).doc(`${set}_${n}`)
const lockRef = (eventId: string) => adminDb.collection(COLLECTIONS.DELIVERY_LOCKS).doc(eventId)
const isActive = (j: Pick<CertificateEmailJob, 'status'> | null | undefined): boolean => j?.status === 'pending' || j?.status === 'processing'

/** `limit` confirmed targets from position `from`. Reads one or two documents however long the list is. */
export async function readTargets(set: string, from: number, limit: number): Promise<DeliveryTarget[]> {
  const out: DeliveryTarget[] = []
  for (let n = Math.floor(from / TARGETS_PER_DOC); out.length < limit; n++) {
    const snap = await targetsRef(set, n).get()
    if (!snap.exists) break
    const list = snap.get('targets') as DeliveryTarget[]
    out.push(...list.slice(n === Math.floor(from / TARGETS_PER_DOC) ? from % TARGETS_PER_DOC : 0))
    if (list.length < TARGETS_PER_DOC) break
  }
  return out.slice(0, limit)
}

/** The event's running delivery, or null. */
export async function activeDelivery(organizerUid: string, eventId: string): Promise<CertificateEmailJob | null> {
  const jobId = (await lockRef(eventId).get()).get('jobId') as string | undefined
  const job = jobId ? await getEmailJob(jobId) : null
  return job && job.organizerUid === organizerUid && job.eventId === eventId && isActive(job) ? job : null
}

/** What the running delivery has still to send: shown as "Queued". */
export async function queuedChannels(job: CertificateEmailJob | null): Promise<QueuedChannels> {
  if (!job?.targetSet) return new Map()
  const rest = await readTargets(job.targetSet, Number(job.cursor ?? 0), MAX_DELIVERY_TARGETS)
  return new Map(rest.map(t => [t.id, t.intents]))
}

// ─── Review ──────────────────────────────────────────────────────────────────

async function* batchesOf(organizerUid: string, eventId: string, scope: DeliveryScope): AsyncGenerator<Certificate[]> {
  if (scope.kind === 'all') { yield* eachCertificateBatch(eventId, organizerUid); return }
  for (let i = 0; i < scope.ids.length; i += 300) yield await getCertificatesByIds(eventId, organizerUid, scope.ids.slice(i, i + 300))
}

/** Counts what a delivery would send. Sends and writes nothing. A channel that cannot be used is never planned. */
export async function planDelivery(
  organizerUid: string, eventId: string, scope: DeliveryScope, options: DeliveryOptions, channels: DeliveryChannelsStatus,
): Promise<{ plan: DeliveryPlan; targets: DeliveryTarget[] }> {
  const plan = emptyPlan()
  const targets: DeliveryTarget[] = []
  const o: DeliveryOptions = {
    ...options,
    channels: { email: options.channels.email && channelUsable(channels.email), whatsapp: options.channels.whatsapp && channelUsable(channels.whatsapp) },
  }
  const queued = await queuedChannels(await activeDelivery(organizerUid, eventId))
  for await (const certs of batchesOf(organizerUid, eventId, scope)) {
    const deliveries = await loadDeliveries(certs, queued)
    for (const c of certs) {
      const intents = planCertificate(plan, c, deliveries.get(c.certificateId)!, o)
      if (intents) targets.push({ id: c.certificateId, intents })
    }
  }
  if (scope.kind === 'ids') { plan.notValid += scope.ids.length - plan.selected; plan.selected = scope.ids.length }   // deleted since
  return { plan, targets }
}

// ─── Confirm ─────────────────────────────────────────────────────────────────

export type StartDeliveryResult =
  | { ok: true; job: CertificateEmailJob; existing: boolean }
  | { ok: false; code: 'PLAN_CHANGED' | 'NOTHING_TO_SEND' | 'DELIVERY_RUNNING' | 'NOT_ENOUGH_MESSAGES' | 'TOO_MANY_RECIPIENTS'; error: string; plan: DeliveryPlan }

export async function startDelivery(a: {
  organizerUid: string; eventId: string; eventSlug: string | null; actorUid: string
  scope: DeliveryScope; options: DeliveryOptions
  /** The numbers on the confirmation the organizer accepted. */
  confirm: { email: number; whatsapp: number }
  requestKey: string
}): Promise<StartDeliveryResult> {
  const jobId = `dlv_${createHash('sha256').update(`${a.organizerUid}|${a.eventId}|${a.requestKey}`).digest('hex').slice(0, 32)}`
  const before = await getEmailJob(jobId)
  if (before) return { ok: true, job: before, existing: true }

  const channels = await deliveryChannels(a.organizerUid, a.eventId, a.eventSlug)
  const { plan, targets } = await planDelivery(a.organizerUid, a.eventId, a.scope, a.options, channels)
  const refuse = (code: Extract<StartDeliveryResult, { ok: false }>['code'], error: string): StartDeliveryResult => ({ ok: false, code, error, plan })
  const running = () => refuse('DELIVERY_RUNNING', 'A delivery is already running for this event. Wait for it to finish, or stop it first.')
  if (await activeDelivery(a.organizerUid, a.eventId)) return running()
  if (plan.email.toSend !== a.confirm.email || plan.whatsapp.toSend !== a.confirm.whatsapp) {
    return refuse('PLAN_CHANGED', 'The numbers changed while you were reviewing, so nothing was sent. Check the updated summary and confirm again.')
  }
  if (!targets.length) return refuse('NOTHING_TO_SEND', 'There is nothing to send to these recipients.')
  if (targets.length > MAX_DELIVERY_TARGETS) return refuse('TOO_MANY_RECIPIENTS', `One delivery covers up to ${MAX_DELIVERY_TARGETS.toLocaleString('en-IN')} recipients. Select fewer.`)
  const left = channels.whatsapp.remaining
  if (plan.whatsapp.toSend > 0 && (left === null || plan.whatsapp.toSend > left)) {
    return refuse('NOT_ENOUGH_MESSAGES', left === null
      ? 'Your remaining WhatsApp messages could not be checked, so nothing was sent. Try again in a moment.'
      : `This needs ${plan.whatsapp.toSend.toLocaleString('en-IN')} WhatsApp messages, but ${left.toLocaleString('en-IN')} are left. Select fewer recipients, send by email only, or buy more.`)
  }

  // The list first, under an id of its own; the job that names it last. A job is never visible without its list, and a
  // request that loses the race leaves the winner's list alone.
  const set = randomBytes(12).toString('hex')
  const parts = Math.ceil(targets.length / TARGETS_PER_DOC)
  for (let n = 0; n < parts; n++) {
    await targetsRef(set, n).set({ eventId: a.eventId, organizerUid: a.organizerUid, targets: targets.slice(n * TARGETS_PER_DOC, (n + 1) * TARGETS_PER_DOC), createdAt: FieldValue.serverTimestamp() })
  }
  const created = await adminDb.runTransaction<'created' | 'existing' | 'running'>(async tx => {
    const jobs = adminDb.collection(COLLECTIONS.EMAIL_JOBS)
    const [mine, lock] = await Promise.all([tx.get(jobs.doc(jobId)), tx.get(lockRef(a.eventId))])
    if (mine.exists) return 'existing'
    const other = lock.get('jobId') as string | undefined
    if (other && isActive((await tx.get(jobs.doc(other))).data() as CertificateEmailJob | undefined)) return 'running'
    txnCreateJob(tx, COLLECTIONS.EMAIL_JOBS, jobId, {
      eventId: a.eventId, organizerUid: a.organizerUid, createdBy: a.actorUid, scopeType: 'selected', certificateIds: null,
      targetSet: set, channels: { email: plan.email.toSend > 0, whatsapp: plan.whatsapp.toSend > 0 }, confirmed: a.confirm,
      needsReview: 0, schemaVersion: CERTIFICATE_SCHEMA_VERSION,
    }, targets.length)
    tx.set(lockRef(a.eventId), { jobId, organizerUid: a.organizerUid, at: FieldValue.serverTimestamp() })
    tx.set(adminDb.collection('teamAuditLogs').doc(), {
      organizerUid: a.organizerUid, actorUid: a.actorUid, action: 'certificates.delivery_started', entityType: 'event', entityId: a.eventId,
      metadata: { jobId, recipients: targets.length, email: a.confirm.email, whatsapp: a.confirm.whatsapp, includeUnknown: a.options.includeUnknown, includeSent: a.options.includeSent },
      createdAt: FieldValue.serverTimestamp(),
    })
    return 'created'
  })
  if (created !== 'created') await Promise.all(Array.from({ length: parts }, (_, n) => targetsRef(set, n).delete().catch(() => undefined)))
  if (created === 'running') return running()
  return { ok: true, job: (await getEmailJob(jobId))!, existing: created === 'existing' }
}
