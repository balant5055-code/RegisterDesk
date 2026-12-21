// GET   /api/organizer/events/[eventId]/certificates/settings — load settings
// PUT   /api/organizer/events/[eventId]/certificates/settings — replace settings
// PATCH /api/organizer/events/[eventId]/certificates/settings — partial update
//
// Security: organizer must be authenticated and own the event. Ownership +
// event existence are both verified by the presence of the event draft under
// the caller's user document (users/{uid}/eventDrafts/{eventId}).

import { NextRequest, NextResponse } from 'next/server'
import { FieldValue }                from 'firebase-admin/firestore'
import { adminDb }                   from '@/lib/firebase/admin'
import { authorizeWorkspace }        from '@/lib/team/workspace'
import { checkDraftCommerceOwnership } from '@/lib/licensing/draftOwnership'
import { getSettings, saveSettings, patchSettings, getActiveTemplate, setActiveTemplate, CertificateServiceError } from '@/lib/certificates/firestore'
import { defaultCertificateSettings, certificatesSwitchedOff } from '@/lib/certificates/types'
import { validateSettingsInput, validateSettingsPatch } from '@/lib/certificates/validation'
import type { CertificateSettings, CertificateSettingsInput } from '@/lib/certificates/types'

type Params = { params: Promise<{ eventId: string }> }

// ─── Auth + ownership ──────────────────────────────────────────────────────────

async function resolveOwner(
  req: NextRequest,
  eventId: string,
): Promise<{ uid: string; callerUid: string; error?: never } | { uid?: never; callerUid?: never; error: NextResponse }> {
  const authz = await authorizeWorkspace(req, 'certificates')
  if (!authz.ok) return { error: NextResponse.json({ error: authz.error }, { status: authz.status }) }
  const uid = authz.workspaceUid

  // Ownership + existence: the draft only exists under its owner's user doc.
  const draftSnap = await adminDb.doc(`users/${uid}/eventDrafts/${eventId}`).get()
  if (!draftSnap.exists) {
    return { error: NextResponse.json({ error: 'Event not found' }, { status: 404 }) }
  }
  // RD-SEC-01 · the settings/template docs are GLOBAL, keyed by draft id alone, and a draft id is
  // neither secret nor unique to its owner (a client can create a draft under its own path with
  // another organizer's id). Every global record bound to this id must be the caller's — same
  // non-disclosing 404 as a missing event.
  if (!(await checkDraftCommerceOwnership(eventId, uid)).ok) {
    return { error: NextResponse.json({ error: 'Event not found' }, { status: 404 }) }
  }

  return { uid, callerUid: authz.callerUid || uid }
}

// ─── Response shape ─────────────────────────────────────────────────────────────

export interface SettingsResponse {
  settings: CertificateSettings | null
  defaults: CertificateSettingsInput
}

// ─── What generation really uses ────────────────────────────────────────────────

/**
 * The settings as generation applies them, so the panel never shows something else: the template that IS active, and the
 * Enable switch off only when an organizer switched it off (see certificatesSwitchedOff).
 */
async function effective<T extends CertificateSettingsInput>(s: T, eventId: string, uid: string): Promise<T> {
  const active = await getActiveTemplate(eventId, uid)
  return { ...s, enabled: !certificatesSwitchedOff(s), activeTemplateId: active?.templateId ?? null }
}

/** Applies an Active Template choice before anything else is saved. An error response ⇒ nothing was saved. */
async function applyActiveTemplate(eventId: string, uid: string, wanted: string | null): Promise<NextResponse | null> {
  try {
    await setActiveTemplate(eventId, uid, wanted)
    return null
  } catch (err) {
    if (!(err instanceof CertificateServiceError)) throw err
    return NextResponse.json({ error: err.message }, { status: err.code === 'not_found' ? 404 : err.code === 'forbidden' ? 403 : 409 })
  }
}

// ─── GET ────────────────────────────────────────────────────────────────────────

export async function GET(req: NextRequest, { params }: Params): Promise<NextResponse> {
  const { eventId } = await params
  const auth = await resolveOwner(req, eventId)
  if (auth.error) return auth.error

  const settings = await getSettings(eventId)
  return NextResponse.json({
    settings: settings ? await effective(settings, eventId, auth.uid) : null,
    defaults: await effective(defaultCertificateSettings(), eventId, auth.uid),
  } satisfies SettingsResponse)
}

// ─── PUT (full replace / upsert) ─────────────────────────────────────────────────

export async function PUT(req: NextRequest, { params }: Params): Promise<NextResponse> {
  const { eventId } = await params
  const auth = await resolveOwner(req, eventId)
  if (auth.error) return auth.error

  let body: unknown
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
  }

  const parsed = validateSettingsInput(body)
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 })

  // A body without `activeTemplateId` (the field was not changed) keeps the current one.
  const chosen = (body as Record<string, unknown>).activeTemplateId !== undefined
  if (chosen) {
    const refused = await applyActiveTemplate(eventId, auth.uid, parsed.value.activeTemplateId)
    if (refused) return refused
  }
  const activeTemplateId = chosen ? parsed.value.activeTemplateId : (await getActiveTemplate(eventId, auth.uid))?.templateId ?? null
  const settings = await saveSettings(eventId, { ...parsed.value, activeTemplateId }, auth.uid)
  return NextResponse.json({ success: true, settings })
}

// ─── PATCH (partial update — enable/disable, single fields, nested groups) ────────

export async function PATCH(req: NextRequest, { params }: Params): Promise<NextResponse> {
  const { eventId } = await params
  const auth = await resolveOwner(req, eventId)
  if (auth.error) return auth.error

  let body: unknown
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
  }

  const parsed = validateSettingsPatch(body)
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 })

  if (parsed.value.activeTemplateId !== undefined) {
    const refused = await applyActiveTemplate(eventId, auth.uid, parsed.value.activeTemplateId)
    if (refused) return refused
  }
  const settings = await patchSettings(eventId, parsed.value, auth.uid)
  // CERT-P4 — who switched certificate email on or off (the WhatsApp switch is recorded by its own route).
  if (parsed.value.delivery) {
    await adminDb.collection('teamAuditLogs').add({
      organizerUid: auth.uid, actorUid: auth.callerUid, action: 'certificates.email_delivery_switched', entityType: 'event', entityId: eventId,
      metadata: { email: parsed.value.delivery.email }, createdAt: FieldValue.serverTimestamp(),
    }).catch(err => console.error('[certificates/settings] audit not recorded:', err instanceof Error ? err.message : err))
  }
  return NextResponse.json({ success: true, settings })
}
