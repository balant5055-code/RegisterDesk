import { NextRequest, NextResponse } from 'next/server'
import { adminDb }                  from '@/lib/firebase/admin'
import { FieldValue }               from 'firebase-admin/firestore'
import { verifyCaller, requireWorkspaceOwner } from '@/lib/team/access'
import { validColor, validImageUrl } from '@/lib/branding/service'
import { validatePhoneNumber }      from '@/lib/communication/phone'
import { ORGANIZER_ALERTS_FIELD, isOrganizerAlert, resolvedOrganizerAlerts, type OrganizerAlert } from '@/lib/whatsapp/notificationPreferences'

// ─── Types ────────────────────────────────────────────────────────────────────

export interface OrganizerSettings {
  organizationName: string
  website:          string
  supportEmail:     string
  supportPhone:     string
  logoUrl:          string | null
  certSignatureUrl: string | null
  emailHeaderUrl:   string | null
  primaryColor:     string
  defaultTimezone:          string
  defaultCurrency:          string
  defaultRegistrationClose: string
  defaultVisibility:        string
  sendRegistrationConfirmation: boolean
  sendEventUpdates:             boolean
  sendEventCancellation:        boolean
  sendCertificateEmails:        boolean
  name:  string
  email: string
  // RD-AUTH-02: PRIVATE organizer account mobile (users/{uid}.mobile). NOT the
  // public organizationProfile.supportPhone. `mobileVerified` is read-only here
  // (flipped by a future phone-OTP flow).
  mobileE164:        string
  mobileCountryCode: string
  mobileVerified:    boolean
  /** RegisterDesk → organizer WhatsApp alerts, account-wide (never an event's attendee messages). On unless turned off. */
  whatsappAlerts:    Record<OrganizerAlert, boolean>
}

// ─── Auth helper ──────────────────────────────────────────────────────────────

// Canonical caller resolution. Delegates to verifyCaller so this route enforces
// the SAME email-verification gate as every other organizer API (previously this
// local helper skipped it — an unverified account could read/patch/DELETE its
// profile). Scoping is unchanged: settings are the caller's own account, so the
// caller uid is used directly (never a workspace uid).
//
// RD-STAFF-SEC-02 H1 — organizer settings are an ORGANIZER's: a gate staff credential is refused (403),
// distinct from no / invalid token (401).
async function requireUid(req: NextRequest): Promise<{ uid: string } | { res: NextResponse }> {
  const caller = await verifyCaller(req)
  if (!caller) return { res: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) }
  const ownerAccess = await requireWorkspaceOwner(caller)
  if (!ownerAccess.ok) return { res: NextResponse.json({ error: ownerAccess.reason }, { status: ownerAccess.status }) }
  return { uid: caller.uid }
}

// ─── GET /api/organizer/settings ─────────────────────────────────────────────

export async function GET(req: NextRequest) {
  const auth = await requireUid(req)
  if ('res' in auth) return auth.res
  const { uid } = auth

  const snap = await adminDb.collection('users').doc(uid).get()
  if (!snap.exists) return NextResponse.json({ error: 'Profile not found' }, { status: 404 })

  const d = snap.data() ?? {}

  const settings: OrganizerSettings = {
    organizationName: (d.organizationName as string)  ?? '',
    website:          (d.organizationProfile as Record<string, string> | undefined)?.website     ?? '',
    supportEmail:     (d.organizationProfile as Record<string, string> | undefined)?.supportEmail ?? '',
    supportPhone:     (d.organizationProfile as Record<string, string> | undefined)?.supportPhone ?? '',
    logoUrl:          (d.branding as Record<string, string | null> | undefined)?.logoUrl          ?? null,
    certSignatureUrl: (d.branding as Record<string, string | null> | undefined)?.certSignatureUrl ?? null,
    emailHeaderUrl:   (d.branding as Record<string, string | null> | undefined)?.emailHeaderUrl   ?? null,
    primaryColor:     (d.branding as Record<string, string> | undefined)?.primaryColor            ?? '#6366f1',
    defaultTimezone:          (d.eventDefaults as Record<string, string> | undefined)?.timezone             ?? 'Asia/Kolkata',
    defaultCurrency:          (d.eventDefaults as Record<string, string> | undefined)?.currency             ?? 'INR',
    defaultRegistrationClose: (d.eventDefaults as Record<string, string> | undefined)?.registrationCloseRule ?? 'event_start',
    defaultVisibility:        (d.eventDefaults as Record<string, string> | undefined)?.visibility           ?? 'public',
    sendRegistrationConfirmation: (d.communications as Record<string, boolean> | undefined)?.sendRegistrationConfirmation ?? true,
    sendEventUpdates:             (d.communications as Record<string, boolean> | undefined)?.sendEventUpdates             ?? true,
    sendEventCancellation:        (d.communications as Record<string, boolean> | undefined)?.sendEventCancellation        ?? true,
    sendCertificateEmails:        (d.communications as Record<string, boolean> | undefined)?.sendCertificateEmails        ?? true,
    name:  (d.name  as string) ?? '',
    email: (d.email as string) ?? '',
    mobileE164:        (d.mobile as Record<string, unknown> | undefined)?.e164        as string  ?? '',
    mobileCountryCode: (d.mobile as Record<string, unknown> | undefined)?.countryCode as string  ?? '',
    mobileVerified:    (d.mobile as Record<string, unknown> | undefined)?.verified    as boolean ?? false,
    whatsappAlerts:    resolvedOrganizerAlerts(d),
  }

  return NextResponse.json({ settings })
}

// ─── PATCH /api/organizer/settings ───────────────────────────────────────────

type PatchBody =
  | { section: 'organization';   data: { organizationName: string; website: string; supportEmail: string; supportPhone: string; logoUrl: string | null } }
  | { section: 'branding';       data: { certSignatureUrl: string | null; emailHeaderUrl: string | null; primaryColor: string } }
  | { section: 'eventDefaults';  data: { defaultTimezone: string; defaultCurrency: string; defaultRegistrationClose: string; defaultVisibility: string } }
  | { section: 'communications'; data: { sendRegistrationConfirmation: boolean; sendEventUpdates: boolean; sendEventCancellation: boolean; sendCertificateEmails: boolean } }
  | { section: 'whatsappAlerts'; data: Partial<Record<OrganizerAlert, boolean>> }
  | { section: 'account';        data: { name: string; mobileE164?: string; mobileCountryCode?: string } }

export async function PATCH(req: NextRequest) {
  const auth = await requireUid(req)
  if ('res' in auth) return auth.res
  const { uid } = auth

  const body = await req.json() as PatchBody

  let update: Record<string, unknown>

  switch (body.section) {
    case 'organization':
      // Validate the branding image URL to the same https-only contract setBranding
      // enforces — this route must not be a validation bypass (RD-ORG-GA-04 F3).
      if (body.data.logoUrl != null && !validImageUrl(body.data.logoUrl)) {
        return NextResponse.json({ error: 'logoUrl must be a valid https image URL.' }, { status: 400 })
      }
      update = {
        organizationName:                   body.data.organizationName,
        'organizationProfile.website':      body.data.website,
        'organizationProfile.supportEmail': body.data.supportEmail,
        'organizationProfile.supportPhone': body.data.supportPhone,
        'branding.logoUrl':                 body.data.logoUrl,
        updatedAt: FieldValue.serverTimestamp(),
      }
      break
    case 'branding':
      // Same validation contract as setBranding (https image URLs, #RRGGBB colour).
      if (body.data.certSignatureUrl != null && !validImageUrl(body.data.certSignatureUrl)) {
        return NextResponse.json({ error: 'certSignatureUrl must be a valid https image URL.' }, { status: 400 })
      }
      if (body.data.emailHeaderUrl != null && !validImageUrl(body.data.emailHeaderUrl)) {
        return NextResponse.json({ error: 'emailHeaderUrl must be a valid https image URL.' }, { status: 400 })
      }
      if (body.data.primaryColor != null && !validColor(body.data.primaryColor)) {
        return NextResponse.json({ error: 'primaryColor must be a hex colour (#RRGGBB).' }, { status: 400 })
      }
      update = {
        'branding.certSignatureUrl': body.data.certSignatureUrl,
        'branding.emailHeaderUrl':   body.data.emailHeaderUrl,
        'branding.primaryColor':     body.data.primaryColor,
        updatedAt: FieldValue.serverTimestamp(),
      }
      break
    case 'eventDefaults':
      update = {
        'eventDefaults.timezone':             body.data.defaultTimezone,
        'eventDefaults.currency':             body.data.defaultCurrency,
        'eventDefaults.registrationCloseRule': body.data.defaultRegistrationClose,
        'eventDefaults.visibility':           body.data.defaultVisibility,
        updatedAt: FieldValue.serverTimestamp(),
      }
      break
    case 'communications':
      update = {
        'communications.sendRegistrationConfirmation': body.data.sendRegistrationConfirmation,
        'communications.sendEventUpdates':             body.data.sendEventUpdates,
        'communications.sendEventCancellation':        body.data.sendEventCancellation,
        'communications.sendCertificateEmails':        body.data.sendCertificateEmails,
        updatedAt: FieldValue.serverTimestamp(),
      }
      break
    case 'whatsappAlerts': {
      // Owner-only like every section here (requireUid). Only the named alerts change; each change is logged.
      const entries = body.data && typeof body.data === 'object' ? Object.entries(body.data) : []
      if (!entries.length || !entries.every(([k, v]) => isOrganizerAlert(k) && typeof v === 'boolean')) {
        return NextResponse.json({ error: 'Choose a WhatsApp alert and whether it is on or off.' }, { status: 400 })
      }
      const ref = adminDb.collection('users').doc(uid)
      const alerts = await adminDb.runTransaction(async tx => {
        const before = resolvedOrganizerAlerts((await tx.get(ref)).data())
        const changed = (entries as [OrganizerAlert, boolean][]).filter(([k, v]) => before[k] !== v)
        if (!changed.length) return before
        tx.update(ref, {
          ...Object.fromEntries(changed.map(([k, v]) => [`${ORGANIZER_ALERTS_FIELD}.${k}`, v])),
          updatedAt: FieldValue.serverTimestamp(),
        })
        tx.set(adminDb.collection('teamAuditLogs').doc(), {
          organizerUid: uid, actorUid: uid, action: 'account.whatsapp_alerts_set', entityType: 'organizer', entityId: uid,
          metadata: { before: Object.fromEntries(changed.map(([k]) => [k, before[k]])), after: Object.fromEntries(changed) },
          createdAt: FieldValue.serverTimestamp(),
        })
        return { ...before, ...Object.fromEntries(changed) }
      })
      return NextResponse.json({ ok: true, whatsappAlerts: alerts })
    }
    case 'account': {
      update = { name: body.data.name, updatedAt: FieldValue.serverTimestamp() }
      // RD-AUTH-02: the PRIVATE account mobile lives on users/{uid}.mobile — written
      // here via dotted paths so `verified`/`verifiedAt` for a FUTURE phone-OTP flow
      // stay intact. A blank value clears the number (disables platform WhatsApp for
      // the account); a non-blank value must be a valid E.164 number.
      if (body.data.mobileE164 !== undefined) {
        const e164 = (body.data.mobileE164 ?? '').trim()
        if (e164 && !validatePhoneNumber(e164).valid) {
          return NextResponse.json({ error: 'Enter a valid mobile number.' }, { status: 400 })
        }
        update['mobile.e164']        = e164
        update['mobile.countryCode'] = (body.data.mobileCountryCode ?? '').trim()
        // A changed number is unverified until re-verified (no phone OTP yet → false).
        update['mobile.verified']    = false
        update['mobile.verifiedAt']  = null
      }
      break
    }
    default:
      return NextResponse.json({ error: 'Unknown section' }, { status: 400 })
  }

  await adminDb.collection('users').doc(uid).update(update)
  return NextResponse.json({ ok: true })
}

// ─── DELETE /api/organizer/settings — REMOVED (RD-ORGANIZER-REMAINING-ALL) ───
//
// This route used to delete `users/{uid}` and the Firebase Auth user, and nothing else.
//
// An organizer uid is referenced by their events, every registration under those events, their
// wallet, their settlements, their licences and their staff credentials. Removing the identity
// and leaving all of that behind produced a published event whose owner could not be resolved:
// unmoderatable, unsettleable, and impossible to explain to the attendees holding its tickets.
// It also let an organizer with pending settlements erase themselves mid-payout.
//
// There is no method here now, so the route answers 405. Account deletion is an ADMIN
// operation with server-side eligibility rules:
//
//   GET/DELETE /api/admin/organizers/[uid]/delete   →  lib/admin/organizerDeletion.ts
//
// It refuses outright unless the organizer has no events in any lifecycle state, no drafts, no
// registrations, no campaigns and no money — and then deletes an explicit manifest of
// organizer-owned records, in a resumable job, with Firebase Auth strictly last.
//
// DO NOT reintroduce a self-delete that bypasses those checks. If organizer-initiated deletion
// is wanted, it belongs in front of the SAME eligibility gate.
