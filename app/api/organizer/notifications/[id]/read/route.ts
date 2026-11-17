// POST /api/organizer/notifications/[id]/read
//
// Marks a single notification read (Phase H.4.3). Server-side mutation via the
// Admin SDK — client rules forbid writes. Any active workspace member or the
// owner may mark read; the notification is scoped to the workspace inbox.
//
// Batch 6.1:
//   • NC-3 — the notification's CATEGORY must be one the caller may see (the same catalog rule as the feed and
//     mark-all-read). Otherwise it is "not found" (404) and the shared workspace read state is NOT touched — a member
//     could previously mark an item they cannot see (e.g. a wallet notice) read by id, clearing it for the owner too.
//   • NC-9 — a malformed id (e.g. an encoded '/') is "not found", never an HTTP 500.

import { NextRequest, NextResponse } from 'next/server'
import { FieldValue }            from 'firebase-admin/firestore'
import { adminDb }               from '@/lib/firebase/admin'
import { authorizeAnyWorkspace } from '@/lib/team/workspace'
import { canSeeCategory, isNotificationCategory, isSafeNotificationId } from '@/lib/notifications/inbox/catalog'

const notFound = () => NextResponse.json({ error: 'Notification not found' }, { status: 404 })

export async function POST(
  req:     NextRequest,
  context: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  const authz = await authorizeAnyWorkspace(req)
  if (!authz.ok) return NextResponse.json({ error: authz.error }, { status: authz.status })

  const { id } = await context.params
  if (!isSafeNotificationId(id)) return notFound()
  const ref = adminDb.doc(`users/${authz.workspaceUid}/notifications/${id}`)
  const snap = await ref.get()
  if (!snap.exists) return notFound()
  const category = snap.get('category')
  if (typeof category !== 'string' || !isNotificationCategory(category) || !canSeeCategory(category, authz.permissions)) return notFound()

  await ref.update({ read: true, updatedAt: FieldValue.serverTimestamp() })
  return NextResponse.json({ success: true })
}
