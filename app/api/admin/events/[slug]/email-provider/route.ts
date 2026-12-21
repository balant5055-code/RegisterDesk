// PATCH /api/admin/events/[slug]/email-provider
//
// ADMIN-ONLY control over which transport carries an event's attendee mail.
//
// ═══ WHY THIS IS ITS OWN ENDPOINT ════════════════════════════════════════════
// PATCH /api/admin/events/[slug] is the MODERATION endpoint (take_down / restore /
// under_review). Mixing an infrastructure setting into it would put two unrelated
// authorities behind one contract. This route does exactly one thing.
//
// ═══ TRUST BOUNDARY ══════════════════════════════════════════════════════════
// The body may carry ONE setting with ONE of two enum values (and a reason for the audit). It can never supply an API
// key, a provider URL, a credential or an arbitrary provider name — `isEmailProviderName`
// is the only thing that decides what is acceptable, and it is the same guard the send
// path uses. Nothing about provider credentials is read or returned here.
//
// The organizer edit route refuses this field outright (403), so this is the ONLY
// write path to events/{slug}.emailProvider.
//
// ═══ WRITE SCOPE ═════════════════════════════════════════════════════════════
// A single-field `update()` on ONE document. NOT `set()` — a full-document write here
// would destroy the event. Nothing else is touched: no draft, no content, no pricing,
// no registration data, no templates, no SES/Resend configuration.

import { NextRequest, NextResponse } from 'next/server'
import { adminDb }                   from '@/lib/firebase/admin'
import { parseFinancialReason, reasonErrorResponse, requireSuperAdmin } from '@/lib/admin/financialGuard'
import { stageAdminAudit }           from '@/lib/admin/audit'
import {
  isEmailProviderName, parseEmailProviderName, type EmailProviderName,
} from '@/lib/email/providerName'

export const dynamic = 'force-dynamic'

interface RouteContext {
  params: Promise<{ slug: string }>
}

interface PatchBody {
  emailProvider?: unknown
  reason?: unknown
}

export interface AdminEmailProviderPatchResponse {
  slug:          string
  emailProvider: EmailProviderName
}

export async function PATCH(req: NextRequest, ctx: RouteContext): Promise<NextResponse> {
  const guard = await requireSuperAdmin(req)
  if (guard.response) return guard.response

  const { slug } = await ctx.params

  let body: PatchBody
  try { body = await req.json() as PatchBody }
  catch { return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 }) }

  // Enum or nothing. Anything else — a credential, a URL, 'sendgrid', an object — is a 400.
  const emailProvider = body.emailProvider
  if (!isEmailProviderName(emailProvider)) {
    return NextResponse.json(
      { error: "emailProvider must be 'ses' or 'resend'" },
      { status: 400 },
    )
  }

  // RD-E360-P7 — a reason is required, and recorded with the change.
  const given = parseFinancialReason(body.reason)
  if (!given.ok) return reasonErrorResponse(given)

  const ref = adminDb.collection('events').doc(slug)
  let found: boolean
  try {
    // The change and its audit record commit together: a failed audit write changes nothing.
    found = await adminDb.runTransaction(async txn => {
      const snap = await txn.get(ref)
      if (!snap.exists) return false
      // The real transition, read through the shared parser so an event with no stored value is honestly
      // reported as having been on 'ses'.
      const previous = parseEmailProviderName(snap.data()?.emailProvider)
      txn.update(ref, { emailProvider })
      stageAdminAudit(txn, {
        adminUid: guard.uid,
        actorRole: 'super_admin',
        action:     'event.email_provider_changed',
        entityType: 'event',
        entityId:   slug,
        reason:     given.reason,
        metadata:   { from: previous, to: emailProvider },
      })
      return true
    })
  } catch (err) {
    console.error('[admin/events/email-provider] update failed', err instanceof Error ? err.name : typeof err)
    return NextResponse.json({ error: 'Could not save the change. Nothing was changed.' }, { status: 500 })
  }
  if (!found) return NextResponse.json({ error: 'Event not found' }, { status: 404 })

  return NextResponse.json({
    slug,
    emailProvider,
  } satisfies AdminEmailProviderPatchResponse)
}
