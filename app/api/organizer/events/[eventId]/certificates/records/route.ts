// GET /api/organizer/events/[eventId]/certificates/records
//
// The event's certificates, newest first, a page at a time, with each recipient's contact and delivery state.
//   ?limit, ?cursor            paging
//   ?q, ?email, ?whatsapp, ?record, ?missing
//                              search and filters (lib/certificates/delivery). They run HERE, over every certificate of
//                              the event, not over what the browser has loaded.
//   ?delivery=1                each row also carries its contact and delivery state
//   ?total=1                   also: how many certificates match in all
//   ?ids=1                     only the ids of every match ("Select all matching")
//   ?registrationId            only this registration's certificates
// Security: auth + event ownership. A phone number is never returned: only its last digits.

import { NextRequest, NextResponse } from 'next/server'
import { adminDb }                   from '@/lib/firebase/admin'
import { authorizeWorkspace }        from '@/lib/team/workspace'
import { RATE_POLICY, rateLimitedResponse } from '@/lib/rateLimit/policies'
import { countEventCertificates, listEventCertificatesPage, listRegistrationCertificates } from '@/lib/certificates/firestore'
import { eachCertificateBatch, loadDeliveries } from '@/lib/certificates/deliveryRecipients'
import { activeDelivery, queuedChannels } from '@/lib/certificates/deliveryJob'
import { emailState, filterNeedsContact, isFiltering, matchesRecipient, MAX_DELIVERY_TARGETS, parseRecipientFilter, whatsappState, type RecipientDelivery, type RecipientFilter } from '@/lib/certificates/delivery'
import { serializeCertificate }      from '@/lib/certificates/types'
import type { Certificate, SerializedCertificate } from '@/lib/certificates/types'

type Params = { params: Promise<{ eventId: string }> }

export const maxDuration = 60

export type CertificateRecord = SerializedCertificate & { delivery?: RecipientDelivery }
export interface CertificateRecordsResponse {
  certificates: CertificateRecord[]
  hasMore:      boolean
  nextCursor:   string | null
  /** With ?total=1 — every certificate that matches, not just this page. */
  total?:       number
}
export interface CertificateIdsResponse { ids: string[]; truncated: boolean }

type Queued = Awaited<ReturnType<typeof queuedChannels>>

/** The matches of one batch. Contact details and earlier WhatsApp messages are read only when the filter needs them. */
async function matching(batch: Certificate[], f: RecipientFilter, queued: Queued): Promise<Certificate[]> {
  // What the certificate alone decides first, so the extra reads are only for rows that could still match.
  const candidates = batch.filter(c => matchesRecipient(c, { email: emailState(c), whatsapp: whatsappState(c) }, { q: f.q, record: f.record }))
  if (!f.email && !f.whatsapp && !f.overall && !filterNeedsContact(f)) return candidates
  // The WhatsApp state (and so the overall one) needs the earlier-message records of certificates from before CERT-P4.
  if (!f.whatsapp && !f.overall && !filterNeedsContact(f)) {
    return candidates.filter(c => matchesRecipient(c, { email: queued.get(c.certificateId)?.email && emailState(c) !== 'sending' ? 'queued' : emailState(c), whatsapp: whatsappState(c) }, f))
  }
  const d = await loadDeliveries(candidates, queued)
  return candidates.filter(c => { const r = d.get(c.certificateId)!; return matchesRecipient(c, { email: r.email.state, whatsapp: r.whatsapp.state }, f, r.contact) })
}

export async function GET(req: NextRequest, { params }: Params): Promise<NextResponse> {
  const authz = await authorizeWorkspace(req, 'certificates')
  if (!authz.ok) return NextResponse.json({ error: authz.error }, { status: authz.status })
  const uid = authz.workspaceUid

  const { eventId } = await params
  const draftSnap = await adminDb.doc(`users/${uid}/eventDrafts/${eventId}`).get()
  if (!draftSnap.exists) return NextResponse.json({ error: 'Event not found' }, { status: 404 })

  const p = req.nextUrl.searchParams
  const rawLimit = Number(p.get('limit') ?? '200')
  const pageSize = [50, 100, 200, 500].includes(rawLimit) ? rawLimit : 200
  const cursor   = p.get('cursor') ?? null
  const filter   = parseRecipientFilter(p)
  const headers  = { 'Cache-Control': 'no-store' }

  const registrationId = p.get('registrationId')
  if (registrationId) {
    const certs = await listRegistrationCertificates(eventId, uid, registrationId)
    return NextResponse.json({ certificates: certs.map(serializeCertificate), hasMore: false, nextCursor: null } satisfies CertificateRecordsResponse, { headers })
  }

  if (isFiltering(filter) || p.get('ids') === '1') {
    const limited = rateLimitedResponse(`${uid}:${authz.callerUid || uid}`, RATE_POLICY.certificateRecipientSearch)
    if (limited) return limited
  }
  const queued = isFiltering(filter) || p.get('delivery') === '1' ? await queuedChannels(await activeDelivery(uid, eventId)) : new Map()
  // The contact and delivery state cost a few reads a row: only for the screen that shows them.
  const serialize = async (certs: Certificate[]): Promise<CertificateRecord[]> => {
    if (p.get('delivery') !== '1') return certs.map(serializeCertificate)
    const d = await loadDeliveries(certs, queued)
    return certs.map(c => ({ ...serializeCertificate(c), delivery: d.get(c.certificateId) }))
  }

  if (p.get('ids') === '1') {
    const ids: string[] = []
    for await (const batch of eachCertificateBatch(eventId, uid)) {
      ids.push(...(await matching(batch, filter, queued)).map(c => c.certificateId))
      if (ids.length > MAX_DELIVERY_TARGETS) break
    }
    return NextResponse.json({ ids: ids.slice(0, MAX_DELIVERY_TARGETS), truncated: ids.length > MAX_DELIVERY_TARGETS } satisfies CertificateIdsResponse, { headers })
  }

  const wantTotal = p.get('total') === '1'
  if (!isFiltering(filter)) {
    const [page, total] = await Promise.all([
      listEventCertificatesPage(eventId, uid, { pageSize, cursor }),
      wantTotal ? countEventCertificates(eventId, uid) : Promise.resolve(undefined),
    ])
    return NextResponse.json({
      certificates: await serialize(page.certificates), hasMore: page.hasMore, nextCursor: page.nextCursor, ...(total !== undefined ? { total } : {}),
    } satisfies CertificateRecordsResponse, { headers })
  }

  // A filtered page: read on until it is full. The total needs the whole event, so it is asked for once, with page one.
  const found: Certificate[] = []
  let total = 0
  for await (const batch of eachCertificateBatch(eventId, uid, { after: cursor })) {
    const hits = await matching(batch, filter, queued)
    total += hits.length
    if (found.length <= pageSize) found.push(...hits)
    if (!wantTotal && found.length > pageSize) break
  }
  const page = found.slice(0, pageSize), hasMore = found.length > pageSize
  return NextResponse.json({
    certificates: await serialize(page), hasMore, nextCursor: hasMore ? page[page.length - 1].certificateId : null, ...(wantTotal ? { total } : {}),
  } satisfies CertificateRecordsResponse, { headers })
}
