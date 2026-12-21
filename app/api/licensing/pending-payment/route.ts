// POST /api/licensing/pending-payment — CERT-P1
//
// "What happened to the payment I already started?" for an event's services, answered by the SERVER from Razorpay.
//
//   body     { eventId: <draftId> }
//   returns  { state: 'none' | 'clear' | 'in_progress' | 'unknown' | 'applied' | 'held', message }
//
// A captured payment whose confirmation never reached the browser is settled here through the same exactly-once
// settlement as the webhook. Never opens a checkout and never takes an order id, amount or status from the caller.

import { NextRequest, NextResponse } from 'next/server'
import { authorizeWorkspace } from '@/lib/team/workspace'
import { adminDb } from '@/lib/firebase/admin'
import { checkDraftCommerceOwnership, DRAFT_COMMERCE_FORBIDDEN_MESSAGE } from '@/lib/licensing/draftOwnership'
import { readDraftCoverage } from '@/lib/licensing/draftCoverage'
import { resolvePendingServicePayment, pendingCapacityOrderSelling, pendingPaymentRefusal, strictestPendingState, type PendingPaymentState } from '@/lib/licensing/pendingServicePayment'

export const dynamic = 'force-dynamic'
const json = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } })

export async function POST(req: NextRequest): Promise<NextResponse> {
  const authz = await authorizeWorkspace(req, 'events')
  if (!authz.ok) return json({ error: authz.error }, authz.status)
  const uid = authz.workspaceUid

  let body: { eventId?: unknown }
  try { body = await req.json() as typeof body } catch { return json({ error: 'Invalid JSON body' }, 400) }
  const draftId = typeof body?.eventId === 'string' ? body.eventId.trim() : ''
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(draftId)) return json({ error: 'A valid eventId is required' }, 400)
  const draft = await adminDb.doc(`users/${uid}/eventDrafts/${draftId}`).get()
  if (!draft.exists) return json({ error: 'Event not found.' }, 404)
  if (!(await checkDraftCommerceOwnership(draftId, uid)).ok) return json({ error: DRAFT_COMMERCE_FORBIDDEN_MESSAGE }, 403)

  const slug = draft.get('eventDetails.seo.urlSlug')
  // An add-on and a capacity change carrying services can both be unfinished (for different services): every one is checked.
  const orders = [
    (await readDraftCoverage(draftId, uid)).pendingAddon,
    typeof slug === 'string' && slug ? await pendingCapacityOrderSelling(slug, uid) : null,
  ].filter(o => !!o?.razorpayOrderId)
  if (orders.length === 0) return json({ state: 'none', message: 'There is no unfinished payment for this event.' })

  const states: PendingPaymentState[] = []
  for (const o of orders) states.push((await resolvePendingServicePayment(o!.orderId)).state)
  const state = strictestPendingState(states)
  return json({
    state,
    message: pendingPaymentRefusal(state)?.message ?? 'No payment was received on the earlier checkout, so nothing was charged. You can pay safely.',
  })
}
