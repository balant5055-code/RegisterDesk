// RD-B5 Task 7 · the File Uploads switch — SERVER ONLY. See ./uploadControl for the rules.
//
// Read FRESH on every upload request (never cached): turning uploads off takes effect on the next
// request, and a read failure refuses the upload. Changed only through PUT /api/admin/settings/uploads
// (Super Admin, reason required), with the admin audit row staged in the SAME transaction.

import { NextResponse } from 'next/server'
import { FieldValue } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { stageAdminAudit } from '@/lib/admin/audit'
import {
  UPLOAD_SETTINGS_DOC, UPLOADS_DISABLED_CODE, resolveUploadControl, uploadsRefusalMessage,
  type UploadControlState,
} from './uploadControl'

export async function readUploadControl(): Promise<UploadControlState> {
  try {
    const snap = await adminDb.doc(UPLOAD_SETTINGS_DOC).get()
    return resolveUploadControl({ ok: true, exists: snap.exists, data: snap.data() })
  } catch (err) {
    console.error('[uploads] switch unreadable — refusing uploads', err instanceof Error ? err.message : err)
    return resolveUploadControl({ ok: false })
  }
}

/**
 * The refusal for an upload route, or null when uploads are on. 423 when a Super Admin turned
 * uploads off; 503 when the switch could not be read. The body carries both `error` and
 * `success: false` so every existing client error display shows the message.
 */
export async function uploadsRefusal(): Promise<NextResponse | null> {
  const state = await readUploadControl()
  if (state.enabled) return null
  return NextResponse.json(
    { success: false, error: uploadsRefusalMessage(state.status), code: UPLOADS_DISABLED_CODE },
    { status: state.status === 'disabled' ? 423 : 503, headers: { 'Cache-Control': 'no-store' } },
  )
}

/** Turns uploads on or off and stages the admin audit row with it. */
export async function setUploadControl(enabled: boolean, adminUid: string, reason: string): Promise<UploadControlState> {
  const ref = adminDb.doc(UPLOAD_SETTINGS_DOC)
  return adminDb.runTransaction(async txn => {
    const snap = await txn.get(ref)
    const before = resolveUploadControl({ ok: true, exists: snap.exists, data: snap.data() })
    // Stored explicitly either way, so the state never depends on the document's absence again.
    txn.set(ref, { enabled, updatedAt: FieldValue.serverTimestamp(), updatedBy: adminUid, reason }, { merge: true })
    stageAdminAudit(txn, {
      adminUid, actorRole: 'super_admin', action: 'platform.uploads_switch_changed', entityType: 'platform_settings',
      entityId: 'uploads', reason, changedFields: ['enabled'],
      before: { enabled: before.enabled, status: before.status }, after: { enabled },
    })
    return { enabled, status: enabled ? 'enabled' : 'disabled' } as UploadControlState
  })
}
