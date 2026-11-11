// POST /api/organizer/wallet/topup — RETIRED (RD-COMMS-P1, 410).
//
// This used to create a Razorpay order to add money to the organizer's communication balance
// (organizerWallets/{uid}). Communication capacity is now bought ONLY on the event's License &
// Services step, as an event-scoped allowance — so no NEW money can be added to the balance.
//
// What still works, deliberately:
//   • POST /api/organizer/wallet/topup/verify, GET …/topup/status, the Razorpay payment.captured
//     webhook, the wallet-reconciliation cron and the Super Admin top-up review all keep settling
//     top-up orders that were CREATED BEFORE retirement (they credit exactly once, as before);
//   • what the balance ALREADY funded keeps settling (holds, charge-backs, broadcast refunds).
//     Since RD-WA-BLOCK-01 (2026-10-24) the balance NO LONGER funds a new WhatsApp message
//     (LEGACY_BALANCE_FUNDS_NEW_WHATSAPP = false, lib/communications/capacity), and there is no
//     refund or transfer path for it yet — remediation blueprint P2-7, owner decision D-2.
//
// Same auth gates as before (a non-member learns nothing); then 410 before any read or write.

import { NextRequest, NextResponse } from 'next/server'
import { authorizeWorkspace }        from '@/lib/team/workspace'

const COMMUNICATION_TOPUP_RETIRED_MESSAGE =
  'Adding funds is no longer available. Purchase communication capacity for your event in License & Services.'

export async function POST(req: NextRequest): Promise<NextResponse<{ error: string; code: string } | { error: string }>> {
  const authz = await authorizeWorkspace(req, 'wallet')
  if (!authz.ok) return NextResponse.json({ error: authz.error }, { status: authz.status })
  return NextResponse.json(
    { error: COMMUNICATION_TOPUP_RETIRED_MESSAGE, code: 'COMMUNICATION_TOPUP_RETIRED' },
    { status: 410, headers: { 'Cache-Control': 'no-store' } },
  )
}
