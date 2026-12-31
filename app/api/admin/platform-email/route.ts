// GET /api/admin/platform-email[?cursor=<iso>] — Super Admin ONLY (requireSuperAdmin). READ-ONLY.
//
// RD-NOTIFY-ADMIN-02 — the PLATFORM (Super Admin) emails: the super_admins outbox notices, the critical operations
// alert and the new-organizer notice. Each row: what it was, the recipient KEY and DOMAIN (never the full address),
// whether the provider accepted it, what SES later reported (delivered / bounced / complaint), and the diagnosis.
// Deliberately separate from Email Recovery, which is event-wise by design. Nothing here sends, retries or writes.

import { NextRequest, NextResponse } from 'next/server'
import { requireSuperAdmin } from '@/lib/admin/financialGuard'
import { listPlatformEmailDeliveries, diagnosePlatformEmail } from '@/lib/notifications/platformEmailDelivery'
import { ADMIN_ALERT_EMAIL, isPlatformMailbox, mailDomainOf } from '@/lib/notifications/adminAlertRecipient'
import { allowedSesTopics } from '@/lib/email/snsSecurity'

export const dynamic = 'force-dynamic'
const NO_STORE = { 'Cache-Control': 'no-store' }

export async function GET(req: NextRequest): Promise<NextResponse> {
  const gate = await requireSuperAdmin(req)
  if (gate.response) return gate.response
  const cursor = (req.nextUrl.searchParams.get('cursor') ?? '').trim()
  if (cursor && !Number.isFinite(Date.parse(cursor))) return NextResponse.json({ error: 'Invalid cursor' }, { status: 400 })
  try {
    const page = await listPlatformEmailDeliveries({ cursor: cursor || null })
    return NextResponse.json({
      rows: page.rows.map(r => ({ ...r, diagnosis: diagnosePlatformEmail(r) })),
      nextCursor: page.nextCursor,
      // Configuration facts the page explains — the domain only, never the address.
      recipient: { domain: mailDomainOf(ADMIN_ALERT_EMAIL), onPlatformDomain: isPlatformMailbox(ADMIN_ALERT_EMAIL) },
      feedbackConfigured: allowedSesTopics().size > 0,
    }, { headers: NO_STORE })
  } catch (e) {
    console.error('[admin/platform-email] list failed:', e instanceof Error ? e.message : 'unknown error')
    return NextResponse.json({ error: 'Failed to load' }, { status: 500 })
  }
}
