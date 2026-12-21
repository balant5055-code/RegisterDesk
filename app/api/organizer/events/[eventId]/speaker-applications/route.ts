// GET  /api/organizer/events/[eventId]/speaker-applications
// Returns all speaker applications for the event.

import { NextRequest, NextResponse }   from 'next/server'
import { emailUrl } from '@/lib/email/appUrl'
import { FieldValue }                  from 'firebase-admin/firestore'
import { adminDb }                     from '@/lib/firebase/admin'
import { authorizeWorkspace }          from '@/lib/team/workspace'
import { notificationEngine, NotificationType, NotificationChannel } from '@/lib/notifications'
import { resolveEventEmailProvider } from '@/lib/email/resolveEventProvider'
import type {
  SpeakerApplicationSummary,
  SpeakerApplicationsApiResponse,
  ApplicationStatus,
} from '@/lib/applications/types'
import { resolveOwnedEventSlug } from '@/lib/events/liveEventRef'

// EMAIL-REL-5 — event links in email use the canonical email origin (lib/email/appUrl), never a literal / a second env var
const eventEmailUrl = (slug: string): string => { try { return emailUrl(`/events/${slug}`) } catch { return `https://registerdesk.in/events/${slug}` } }

function toISO(ts: unknown): string {
  if (!ts) return ''
  if (typeof (ts as { toDate?: () => Date }).toDate === 'function')
    return (ts as { toDate: () => Date }).toDate().toISOString()
  return ''
}

async function resolveSlugAndName(uid: string, eventId: string): Promise<{ slug: string; name: string } | null> {
  const snap = await adminDb.doc(`users/${uid}/eventDrafts/${eventId}`).get()
  if (!snap.exists) return null
  const d   = snap.data() as Record<string, unknown>
  const ed  = d.eventDetails as Record<string, unknown> | null
  // RD-CE-FIX C1 · only a slug proven to be THIS workspace's live event (the pointer is client-writable).
  const slug = await resolveOwnedEventSlug(uid, eventId, d)
  if (!slug) return null
  const name = typeof (ed?.info as Record<string, unknown> | null)?.name === 'string'
    ? (ed!.info as Record<string, unknown>).name as string
    : slug
  return { slug, name }
}

type Ctx = { params: Promise<{ eventId: string }> }

export async function GET(req: NextRequest, { params }: Ctx): Promise<NextResponse> {
  const authz = await authorizeWorkspace(req, 'events')
  if (!authz.ok) return NextResponse.json({ error: authz.error }, { status: authz.status })
  const uid = authz.workspaceUid

  const { eventId } = await params
  const meta = await resolveSlugAndName(uid, eventId)
  if (!meta) return NextResponse.json({ error: 'Event not found' }, { status: 404 })

  const snap = await adminDb
    .collection('speakerApplications')
    .where('organizerUid', '==', uid)
    .where('eventSlug',    '==', meta.slug)
    .orderBy('submittedAt', 'desc')
    .limit(1000)
    .get()

  const applications: SpeakerApplicationSummary[] = snap.docs.map(doc => {
    const d = doc.data() as Record<string, unknown>
    return {
      id:               doc.id,
      status:           (d.status as ApplicationStatus | undefined) ?? 'pending',
      submittedAt:      toISO(d.submittedAt),
      reviewedAt:       toISO(d.reviewedAt),
      name:             String(d.name             ?? ''),
      email:            String(d.email            ?? ''),
      phone:            String(d.phone            ?? ''),
      jobTitle:         String(d.jobTitle         ?? ''),
      company:          String(d.company          ?? ''),
      bio:              String(d.bio              ?? ''),
      talkTitle:        String(d.talkTitle        ?? ''),
      talkAbstract:     String(d.talkAbstract     ?? ''),
      talkDuration:     String(d.talkDuration     ?? ''),
      previousSpeaking: String(d.previousSpeaking ?? ''),
      portfolioUrl:     String(d.portfolioUrl     ?? ''),
    }
  })

  const pending  = applications.filter(a => a.status === 'pending').length
  const approved = applications.filter(a => a.status === 'approved').length
  const rejected = applications.filter(a => a.status === 'rejected').length

  const body: SpeakerApplicationsApiResponse = {
    total: applications.length, pending, approved, rejected, applications,
  }
  return NextResponse.json(body)
}

// ─── PATCH — update a single application status ───────────────────────────────
// Body: { appId: string, status: 'approved' | 'rejected', note?: string }

export async function PATCH(req: NextRequest, { params }: Ctx): Promise<NextResponse> {
  const authz = await authorizeWorkspace(req, 'events')
  if (!authz.ok) return NextResponse.json({ error: authz.error }, { status: authz.status })
  const uid = authz.workspaceUid

  const { eventId } = await params
  const meta = await resolveSlugAndName(uid, eventId)
  if (!meta) return NextResponse.json({ error: 'Event not found' }, { status: 404 })

  let body: Record<string, unknown>
  try { body = await req.json() as Record<string, unknown> }
  catch { return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 }) }

  const appId  = String(body.appId  ?? '').trim()
  const status = String(body.status ?? '').trim() as ApplicationStatus
  const note   = typeof body.note === 'string' ? body.note.trim() : undefined

  if (!appId)                              return NextResponse.json({ error: 'appId required' },    { status: 422 })
  if (status !== 'approved' && status !== 'rejected')
                                           return NextResponse.json({ error: 'status must be approved or rejected' }, { status: 422 })

  const appRef = adminDb.collection('speakerApplications').doc(appId)
  const appSnap = await appRef.get()
  if (!appSnap.exists) return NextResponse.json({ error: 'Application not found' }, { status: 404 })

  const appData = appSnap.data() as Record<string, unknown>
  if (appData.organizerUid !== uid || appData.eventSlug !== meta.slug) {
    return NextResponse.json({ error: 'Not authorized' }, { status: 403 })
  }

  await appRef.update({ status, reviewedAt: FieldValue.serverTimestamp() })

  // Send status email (non-critical)
  try {
    // RD-EMAIL-PROVIDER — applicant mail rides the same transport as the event.
    const emailProviderName = await resolveEventEmailProvider(meta.slug)
    if (notificationEngine.isAvailable(NotificationChannel.EMAIL, emailProviderName) && typeof appData.email === 'string') {
      await notificationEngine.send(NotificationType.APPLICATION_STATUS, {
        to:              appData.email,
        applicantName:   typeof appData.name === 'string' ? appData.name : '',
        eventName:       meta.name,
        applicationType: 'speaker',
        status,
        eventUrl:        eventEmailUrl(meta.slug),
        note,
      }, emailProviderName, { eventSlug: meta.slug })
    }
  } catch { /* email must not break review */ }

  return NextResponse.json({ success: true })
}
