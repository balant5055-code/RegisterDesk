// GET  /api/organizer/events/[eventId]/certificates/delivery — whether each channel can be used, and the running delivery
//      ?summary=1 — instead: what the event's certificates add up to on email and WhatsApp (reads only)
// POST /api/organizer/events/[eventId]/certificates/delivery — review a delivery, or confirm one
//
// Body: { scope: { kind: 'all' } | { kind: 'ids', ids }, channels: { email, whatsapp }, includeUnknown?, includeSent?,
//         confirm?: { email, whatsapp }, requestKey? }
//
// Without `confirm` this only counts: nothing is sent or stored. With it, the numbers are counted again and the delivery
// starts only when they are still the ones the organizer was shown (lib/certificates/deliveryJob). This is the one way
// certificates are sent in bulk: generating, opening, refreshing or leaving a page never gets here.

import { NextRequest, NextResponse } from 'next/server'
import { adminDb } from '@/lib/firebase/admin'
import { authorizeWorkspace } from '@/lib/team/workspace'
import { checkDraftCommerceOwnership } from '@/lib/licensing/draftOwnership'
import { resolveLiveEventRef } from '@/lib/events/liveEventRef'
import { RATE_POLICY, rateLimitedResponse } from '@/lib/rateLimit/policies'
import { activeDelivery, deliveryChannels, planDelivery, startDelivery, type DeliveryScope } from '@/lib/certificates/deliveryJob'
import { MAX_DELIVERY_TARGETS, type DeliveryChannelsStatus, type DeliveryOptions, type DeliveryPlan, type DeliverySummary } from '@/lib/certificates/delivery'
import { summariseDeliveries } from '@/lib/certificates/deliveryRecipients'
import { serializeCertificateEmailJob, type SerializedCertificateEmailJob } from '@/lib/certificates/types'

type Params = { params: Promise<{ eventId: string }> }
type Rec = Record<string, unknown>

export const dynamic     = 'force-dynamic'
export const maxDuration = 60
const NO_STORE = { 'Cache-Control': 'no-store' } as const

export interface DeliveryOverviewResponse { channels: DeliveryChannelsStatus; running: SerializedCertificateEmailJob | null }
export interface DeliveryReviewResponse { plan: DeliveryPlan; channels: DeliveryChannelsStatus }
export interface DeliveryStartResponse { job: SerializedCertificateEmailJob }
export interface DeliverySummaryResponse { summary: DeliverySummary }

const fail = (status: number, error: string, extra: Rec = {}) => NextResponse.json({ error, ...extra }, { status, headers: NO_STORE })

async function authorize(req: NextRequest, eventId: string) {
  const authz = await authorizeWorkspace(req, 'certificates')
  if (!authz.ok) return { error: fail(authz.status, authz.error) }
  const uid = authz.workspaceUid
  const draft = await adminDb.doc(`users/${uid}/eventDrafts/${eventId}`).get()
  // The settings and the delivery lock are global, keyed by the draft id: every one of them must be this organizer's.
  if (!draft.exists || !(await checkDraftCommerceOwnership(eventId, uid)).ok) return { error: fail(404, 'Event not found') }
  const live = await resolveLiveEventRef(eventId, draft.data() as Rec, uid)
  return { uid, callerUid: authz.callerUid || uid, slug: live.ok ? live.ref.id : null }
}

export async function GET(req: NextRequest, { params }: Params): Promise<NextResponse> {
  const { eventId } = await params
  const auth = await authorize(req, eventId)
  if (auth.error) return auth.error
  if (req.nextUrl.searchParams.get('summary') === '1') {
    const limited = rateLimitedResponse(`${auth.uid}:${auth.callerUid}`, RATE_POLICY.certificateDeliveryReview, NO_STORE)
    if (limited) return limited
    return NextResponse.json({ summary: await summariseDeliveries(eventId, auth.uid) } satisfies DeliverySummaryResponse, { headers: NO_STORE })
  }
  const [channels, running] = await Promise.all([deliveryChannels(auth.uid, eventId, auth.slug), activeDelivery(auth.uid, eventId)])
  return NextResponse.json({ channels, running: running ? serializeCertificateEmailJob(running) : null } satisfies DeliveryOverviewResponse, { headers: NO_STORE })
}

function parse(body: Rec): { scope: DeliveryScope; options: DeliveryOptions } | string {
  const s = body.scope as Rec | undefined, ch = body.channels as Rec | undefined
  if (typeof ch?.email !== 'boolean' || typeof ch?.whatsapp !== 'boolean') return 'Choose which channels to use.'
  const options = { channels: { email: ch.email, whatsapp: ch.whatsapp }, includeUnknown: body.includeUnknown === true, includeSent: body.includeSent === true }
  if (s?.kind === 'all') return { scope: { kind: 'all' }, options }
  if (s?.kind !== 'ids' || !Array.isArray(s.ids)) return 'Choose who to deliver to.'
  const ids = [...new Set(s.ids)]
  if (!ids.length || !ids.every((id): id is string => typeof id === 'string' && /^[\w-]{1,64}$/.test(id))) return 'Choose who to deliver to.'
  if (ids.length > MAX_DELIVERY_TARGETS) return `One delivery covers up to ${MAX_DELIVERY_TARGETS.toLocaleString('en-IN')} recipients.`
  return { scope: { kind: 'ids', ids }, options }
}

export async function POST(req: NextRequest, { params }: Params): Promise<NextResponse> {
  const { eventId } = await params
  const auth = await authorize(req, eventId)
  if (auth.error) return auth.error

  const body = await req.json().catch(() => null) as Rec | null
  const parsed = body ? parse(body) : 'Invalid request.'
  if (typeof parsed === 'string') return fail(400, parsed)
  const who = `${auth.uid}:${auth.callerUid}`

  if (body!.confirm === undefined) {
    const limited = rateLimitedResponse(who, RATE_POLICY.certificateDeliveryReview, NO_STORE)
    if (limited) return limited
    const channels = await deliveryChannels(auth.uid, eventId, auth.slug)
    const { plan } = await planDelivery(auth.uid, eventId, parsed.scope, parsed.options, channels)
    return NextResponse.json({ plan, channels } satisfies DeliveryReviewResponse, { headers: NO_STORE })
  }

  const confirm = body!.confirm as Rec | null
  const count = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0
  if (!count(confirm?.email) || !count(confirm?.whatsapp) || typeof body!.requestKey !== 'string' || !/^[\w-]{16,64}$/.test(body!.requestKey)) {
    return fail(400, 'Review the delivery before confirming it.')
  }
  const limited = rateLimitedResponse(who, RATE_POLICY.certificateDeliveryStart, NO_STORE)
  if (limited) return limited
  const r = await startDelivery({
    organizerUid: auth.uid, eventId, eventSlug: auth.slug, actorUid: auth.callerUid,
    scope: parsed.scope, options: parsed.options, confirm: { email: confirm.email, whatsapp: confirm.whatsapp }, requestKey: body!.requestKey,
  })
  if (!r.ok) return fail(409, r.error, { code: r.code, plan: r.plan })
  return NextResponse.json({ job: serializeCertificateEmailJob(r.job) } satisfies DeliveryStartResponse, { status: r.existing ? 200 : 202, headers: NO_STORE })
}
