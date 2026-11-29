// POST /api/organizer/notifications/read-all
//
// Marks every unread notification in the workspace inbox read (Phase H.4.3).
// Server-side batch via the Admin SDK. Only categories the caller is permitted
// to see are affected, so a limited team member never clears items they cannot
// view. Bounded per call; returns how many were updated.
//
// Phase 7.5 (L-5) — PAGED. It used to read `read == false limit(400)` and only THEN drop the categories the caller may
// not see, so a limited role (e.g. a manager behind 400 unread payment notices) could never reach — and never clear —
// its own items beyond that first page. Now:
//   • authorization (authorizeAnyWorkspace) is decided FIRST; the inbox is always the caller's own workspace;
//   • the unread items are walked in document-id order in pages of PAGE (index-free: one equality + __name__ order),
//     each page's VISIBLE items updated in one batch (≤ PAGE writes, under Firestore's 500 limit);
//   • a request examines at most SCAN_CAP documents, then answers `complete: false` with `next` (the last document id it
//     examined); the client calls again with `?after=<next>`, so a long run of items the caller may NOT see is never
//     re-scanned and every call makes progress. `after` is only a position inside the caller's OWN inbox (validated
//     id; a missing or foreign id simply restarts from the top) — it can never reach another workspace;
//   • an unknown / legacy category is invisible to everyone (catalog.canSeeCategory, L-4) and is never touched.

import { NextRequest, NextResponse } from 'next/server'
import { RATE_POLICY, rateLimitedResponse } from '@/lib/rateLimit/policies'
import { FieldValue, FieldPath } from 'firebase-admin/firestore'
import { adminDb }               from '@/lib/firebase/admin'
import { authorizeAnyWorkspace } from '@/lib/team/workspace'
import { canSeeCategory, isSafeNotificationId } from '@/lib/notifications/inbox/catalog'
import type { NotificationDoc }  from '@/lib/notifications/inbox/types'

const PAGE     = 400    // Firestore batch write limit is 500; stay comfortably under
const SCAN_CAP = 4_000  // the most unread documents ONE request examines (bounded work per call)

export async function POST(req: NextRequest): Promise<NextResponse> {
  const authz = await authorizeAnyWorkspace(req)
  if (!authz.ok) return NextResponse.json({ error: authz.error }, { status: authz.status })
  // RD-SRCH-NTF WP1 — one click makes up to 10 continuation calls; 30/min allows three full clicks.
  const limited = rateLimitedResponse(`${authz.workspaceUid}:${authz.callerUid}`, RATE_POLICY.organizerNotificationReadAll)
  if (limited) return limited
  const uid = authz.workspaceUid

  // Optional continuation `?after=<id>` (the previous call's `next`). Malformed ⇒ ignored (start from the top). It is a
  // POSITION inside this caller's own inbox only — no body is read and nothing here names a workspace.
  const afterQ = new URL(req.url).searchParams.get('after')
  const after: string | null = afterQ && isSafeNotificationId(afterQ) ? afterQ : null

  const unread = adminDb.collection(`users/${uid}/notifications`).where('read', '==', false).orderBy(FieldPath.documentId())
  let updated  = 0
  let examined = 0
  let cursorId: string | null = after
  let complete = true

  for (;;) {
    const snap = await (cursorId ? unread.startAfter(cursorId) : unread).limit(PAGE).get()
    if (snap.empty) break
    const batch = adminDb.batch()
    const now   = FieldValue.serverTimestamp()
    let inBatch = 0
    for (const doc of snap.docs) {
      const d = doc.data() as Partial<NotificationDoc>
      if (!canSeeCategory(d.category, authz.permissions)) continue
      batch.update(doc.ref, { read: true, updatedAt: now })
      inBatch++
    }
    if (inBatch > 0) await batch.commit()
    updated  += inBatch
    examined += snap.docs.length
    cursorId  = snap.docs[snap.docs.length - 1].id
    if (snap.docs.length < PAGE) break                       // the unread set ended
    if (examined >= SCAN_CAP) { complete = false; break }     // bounded: the client calls again from `next`
  }

  return NextResponse.json({ success: true, updated, complete, ...(complete ? {} : { next: cursorId }) })
}
