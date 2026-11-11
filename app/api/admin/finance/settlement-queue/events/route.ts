// GET /api/admin/finance/settlement-queue/events?organizer=<uid> — P2.1C event picker for ONE organizer.
//
// The organizer's events (events.uid) and donation campaigns (donationCampaigns.uid), bounded, newest first by id —
// the picker sets the queue's exact `event` filter (no free-text scan of the ledger). Names only; no money.
// Super Admin only (the queue's own gate). GET only.

import { NextRequest, NextResponse } from 'next/server'
import { requireSuperAdmin } from '@/lib/admin/financialGuard'
import { adminDb } from '@/lib/firebase/admin'

export const dynamic = 'force-dynamic'

const PICKER_CAP = 200

export interface SettlementQueueEventOption { id: string; type: 'event' | 'campaign'; name: string }
export interface SettlementQueueEventsResponse { events: SettlementQueueEventOption[]; truncated: boolean }

const NO_STORE = { 'Cache-Control': 'no-store' }
const rec = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {})
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null)

export async function GET(req: NextRequest): Promise<NextResponse> {
  const gate = await requireSuperAdmin(req)
  if (gate.response) return gate.response
  const uid = (req.nextUrl.searchParams.get('organizer') ?? '').trim()
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(uid)) return NextResponse.json({ error: 'organizer is required.', code: 'INVALID_ORGANIZER' }, { status: 400, headers: NO_STORE })
  try {
    const [ev, camp] = await Promise.all([
      adminDb.collection('events').where('uid', '==', uid).limit(PICKER_CAP + 1).get(),
      adminDb.collection('donationCampaigns').where('uid', '==', uid).limit(PICKER_CAP + 1).get(),
    ])
    const events: SettlementQueueEventOption[] = [
      ...ev.docs.slice(0, PICKER_CAP).map(d => ({ id: d.id, type: 'event' as const, name: str(rec(rec(d.get('eventDetails')).info).name) ?? d.id })),
      ...camp.docs.slice(0, PICKER_CAP).map(d => ({ id: d.id, type: 'campaign' as const, name: str(rec(rec(d.get('campaignDetails')).basics).title) ?? d.id })),
    ].sort((a, b) => a.name.localeCompare(b.name))
    return NextResponse.json({ events, truncated: ev.size > PICKER_CAP || camp.size > PICKER_CAP } satisfies SettlementQueueEventsResponse, { headers: NO_STORE })
  } catch (err) {
    console.error('[settlement-queue events] failed:', err)
    return NextResponse.json({ error: 'The organizer’s events could not be read.', code: 'READ_FAILED' }, { status: 500, headers: NO_STORE })
  }
}
