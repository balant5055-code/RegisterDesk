// GET /api/admin/payout-profiles
//
// Returns a paginated list of organizer payout profiles for admin review.
// Fetches organizer name and email from users/{uid}.
// Sensitive fields are masked: accountNumber → last 4 digits, PAN → "ABCDE****F"
//
// Query params:
//   page     — 1-based page number, for display (default: 1); a page after the first needs its cursor
//   pageSize — results per page (default: 20, max: 100)
//   status   — 'all' | 'pending' | 'verified' (default: 'all')
//   cursor   — P2.2 · G7: the uid of the last profile of the previous page (nextCursor of that page)
//
// P2.2 · G7 — bounded: ONE cursor page (createdAt desc, then document id) instead of reading the whole collection;
// `total` is an exact count() aggregate of the same filter (no document read); organizer names come from ONE batched
// getAll of the page's users (was one read per profile). Indexes: (isVerified, createdAt↓) for a status filter,
// createdAt for all — both exist. Super Admin only (requireSuperAdmin — ADMIN_UIDS; P2.2 · G9).

import { NextRequest, NextResponse }           from 'next/server'
import { adminDb }                             from '@/lib/firebase/admin'
import { requireSuperAdmin }                   from '@/lib/admin/financialGuard'
import { readVendorPreparationStatus, readCashfreeVendorId } from '@/lib/payout/vendorStatus'
import type { OrganizerPayoutProfileDoc }      from '@/lib/payout/types'
import type {
  AdminPayoutProfileSummary,
  AdminPayoutProfilesResponse,
} from '@/lib/payout/types'
import { decryptPii }                         from '@/lib/payout/encryption'

// ─── Helpers ──────────────────────────────────────────────────────────────────

function tsToISO(ts: unknown): string | null {
  if (!ts) return null
  if (typeof (ts as { toDate?: () => Date }).toDate === 'function')
    return (ts as { toDate: () => Date }).toDate().toISOString()
  return null
}

function maskAccount(acct: string | null): string | null {
  if (!acct) return null
  const trimmed = acct.trim()
  if (trimmed.length <= 4) return `•••• ${trimmed}`
  return `•••• ${trimmed.slice(-4)}`
}

function maskPan(pan: string | null): string | null {
  if (!pan) return null
  const p = pan.trim()
  if (p.length !== 10) return p
  // Format: first 5 chars + **** + last 1 char
  return `${p.slice(0, 5)}****${p.slice(-1)}`
}

// ─── GET ──────────────────────────────────────────────────────────────────────

export async function GET(req: NextRequest): Promise<NextResponse> {
  // P2.2 · G9 — the financial guard (ADMIN_UIDS only, as before; a legacy-claim caller gets the clearer 403)
  const superGate = await requireSuperAdmin(req)
  if (superGate.response) return superGate.response

  const { searchParams } = req.nextUrl
  const page     = Math.max(1, parseInt(searchParams.get('page')     ?? '1',  10) || 1)
  const pageSize = Math.min(100, Math.max(1, parseInt(searchParams.get('pageSize') ?? '20', 10) || 20))
  const status   = searchParams.get('status') ?? 'all'
  const cursor   = searchParams.get('cursor')?.trim() || null
  const bad = (error: string) => NextResponse.json({ error }, { status: 400, headers: { 'Cache-Control': 'no-store' } })
  if (cursor && !/^[A-Za-z0-9_-]{1,128}$/.test(cursor)) return bad('The page cursor is not valid — reload the list.')
  if (page > 1 && !cursor) return bad('A page after the first needs its cursor (nextCursor of the previous page).')

  let filtered: FirebaseFirestore.Query = adminDb.collection('organizerPayoutProfiles')
  if (status === 'pending')  filtered = filtered.where('isVerified', '==', false)
  if (status === 'verified') filtered = filtered.where('isVerified', '==', true)
  let query = filtered.orderBy('createdAt', 'desc')
  if (cursor) {
    const c = await adminDb.collection('organizerPayoutProfiles').doc(cursor).get()
    if (!c.exists) return bad('Unknown cursor — reload the list.')
    query = query.startAfter(c)
  }

  const [snap, count] = await Promise.all([query.limit(pageSize + 1).get(), filtered.count().get()])
  const total = count.data().count
  const docs  = snap.docs.slice(0, pageSize)
  const nextCursor = snap.size > pageSize ? docs[docs.length - 1].id : null

  // the page's organizer user records — ONE batched read (a missing / unreadable user falls back to the uid)
  const users = new Map<string, { name?: string; email?: string }>()
  if (docs.length) {
    try {
      for (const u of await adminDb.getAll(...docs.map(d => adminDb.doc(`users/${d.id}`)))) if (u.exists) users.set(u.id, u.data() as { name?: string; email?: string })
    } catch {
      // non-fatal: use fallback values
    }
  }

  const profiles: AdminPayoutProfileSummary[] = await Promise.all(
    docs.map(async (doc) => {
      const d   = doc.data() as OrganizerPayoutProfileDoc
      const uid = doc.id
      const organizerName  = users.get(uid)?.name  ?? uid
      const organizerEmail = users.get(uid)?.email ?? ''

      return {
        uid,
        organizerName,
        organizerEmail,
        accountHolderName:   d.accountHolderName,
        payoutMethod:        d.payoutMethod,
        bankName:            d.bankName   ?? null,
        // PII stored encrypted (P9.1) — decrypt, then mask for admin display.
        accountNumberMasked: maskAccount(decryptPii(d.accountNumber)),
        ifscCode:            decryptPii(d.ifscCode),
        upiId:               d.upiId      ?? null,
        panNumberMasked:     maskPan(decryptPii(d.panNumber)),
        gstNumber:           d.gstNumber  ?? null,
        isVerified:          d.isVerified ?? false,
        verifiedAt:          tsToISO(d.verifiedAt),
        verifiedBy:          d.verifiedBy    ?? null,
        rejectionNote:       d.rejectionNote ?? null,
        // Phase C — LOCAL vendor preparation. Read through the safe reader so an absent or
        // malformed value presents as `not_started` rather than as reviewed.
        vendorStatus:        readVendorPreparationStatus(d.vendorStatus),
        // Whether a Cashfree vendor EXISTS, as a boolean. The id itself is an external
        // account identifier with no purpose in a list view, so it is not sent.
        hasCashfreeVendor:   readCashfreeVendorId(d.cashfreeVendorId) !== null,
        vendorReviewedAt:    tsToISO(d.vendorReviewedAt),
        createdAt:           tsToISO(d.createdAt),
        updatedAt:           tsToISO(d.updatedAt),
      } satisfies AdminPayoutProfileSummary
    }),
  )

  return NextResponse.json({
    profiles,
    total,
    page,
    pageSize,
    nextCursor,
  } satisfies AdminPayoutProfilesResponse, { headers: { 'Cache-Control': 'no-store' } })
}
