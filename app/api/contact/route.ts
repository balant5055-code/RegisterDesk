// POST /api/contact — the public contact enquiry endpoint.
//
// RD-LAUNCH-02. Closes RD-LAUNCH-01 P0-1: the contact form validated locally and then
// called `setSubmitted(true)`, showing a success panel for a message that was never
// stored or sent. Every enquiry since the page shipped was silently discarded.
//
// The endpoint does exactly one thing per accepted enquiry: ONE Firestore batch holding the enquiry record and its
// support alert. Phase 5D — the alert used to be a direct `sendCustomEmail` whose failure was logged and lost; it is
// now a durable notification-outbox message (lib/notifications/supportEnquiry.ts — references only, the enquiry read
// at delivery, the same recipient and email as before), retried by the outbox, never a direct email.
//
// Deliberately unauthenticated: it is a public contact form. Abuse is bounded by the
// rate limiter and a honeypot rather than by a login wall.

import { NextRequest, NextResponse } from 'next/server'
import { adminDb }                    from '@/lib/firebase/admin'
import { FieldValue }                 from 'firebase-admin/firestore'
import { checkRateLimit, getClientIp } from '@/lib/rateLimit'
import { validateEnquiry, normaliseEnquiry } from '@/lib/marketing/enquiry'
import { stageOutboxMessage, scheduleOutboxDelivery } from '@/lib/notifications/outbox'
import { supportEnquiryNotice, supportEnquiryNoticeId } from '@/lib/notifications/supportEnquiry'

export interface ContactResponse {
  success: boolean
  error?:  string
  /** Field-level messages so the form can mark the offending inputs. */
  fieldErrors?: { field: string; message: string }[]
}

export async function POST(req: NextRequest): Promise<NextResponse<ContactResponse>> {
  // ── 1. Rate limit — 5 enquiries per hour per IP ────────────────────────────
  // A genuine visitor sends one. Five leaves room for a retry after a failure while
  // making the form useless as a spam relay.
  const ip = getClientIp(req)
  const rl = checkRateLimit(ip, 'contact', 5, 60 * 60 * 1000)
  if (rl.limited) {
    return NextResponse.json(
      { success: false, error: 'Too many enquiries from this connection. Please try again later, or email us directly.' },
      {
        status: 429,
        headers: {
          'Retry-After':       String(Math.ceil((rl.resetAt - Date.now()) / 1000)),
          'X-RateLimit-Limit': '5',
          'X-RateLimit-Reset': String(rl.resetAt),
        },
      },
    )
  }

  // ── 2. Parse ───────────────────────────────────────────────────────────────
  let body: unknown
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid request body.' }, { status: 400 })
  }

  // ── 3. Honeypot ────────────────────────────────────────────────────────────
  // A field hidden from humans; only a bot filling every input completes it. Answered
  // with 200 on purpose — telling a bot it was detected just teaches it to adapt.
  const trap = (body as Record<string, unknown>)?.website
  if (typeof trap === 'string' && trap.trim()) {
    return NextResponse.json({ success: true })
  }

  // ── 4. Validate server-side (same rules the form applies) ──────────────────
  const fieldErrors = validateEnquiry(body)
  if (fieldErrors.length > 0) {
    return NextResponse.json(
      { success: false, error: 'Please check the highlighted fields.', fieldErrors },
      { status: 400 },
    )
  }

  const enquiry = normaliseEnquiry(body)

  // ── 5. Store — ONE atomic batch: the enquiry AND its support alert ─────────
  // Phase 5D — the id is generated first, then the enquiry record (the same document `.add()` wrote: created, never
  // overwritten) and its reference-only outbox message (the existing stageOutboxMessage, id `contact_enquiry_<id>`)
  // commit together or not at all: never an alert without its enquiry, never an enquiry without its alert. If the
  // batch fails, nothing was stored and the visitor is told so — exactly as a failed write was answered before.
  const ref = adminDb.collection('enquiries').doc()
  const enquiryId = ref.id
  try {
    const batch = adminDb.batch()
    batch.create(ref, {
      ...enquiry,
      status:    'new',
      createdAt: FieldValue.serverTimestamp(),
    })
    stageOutboxMessage(batch, supportEnquiryNotice(enquiryId))
    await batch.commit()
  } catch (err) {
    // Never surface the underlying error to the browser.
    console.error('[contact] enquiry write failed:', err instanceof Error ? err.message : err)
    return NextResponse.json(
      { success: false, error: 'We could not submit your enquiry just now. Please try again, or email us directly.' },
      { status: 500 },
    )
  }

  // ── 6. Notify — through the outbox, never directly ─────────────────────────
  // Delivered right after the response (the outbox's own scheduler); the ops-alerts cron drain is the backstop, with
  // the outbox's retry, backoff and 'failed' status. A delivery problem can never touch the stored enquiry, and there
  // is no direct-email fallback.
  try { scheduleOutboxDelivery(supportEnquiryNoticeId(enquiryId)) } catch { /* the cron drain delivers it */ }

  return NextResponse.json({ success: true })
}
