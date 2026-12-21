// Who a certificate can be delivered to, and what has happened on each channel. Server-only, read-only.
//
// The address rules are the senders' own: email goes to the certificate's address (a team member's only when they
// verified it and asked for it — ./email), WhatsApp to the booking's phone and only for the person the booking belongs
// to (./whatsapp). Both senders check again at the moment of sending.

import { adminDb } from '@/lib/firebase/admin'
import { platformSuppressedEmails } from '@/lib/firebase/firestore/emailSuppressionList'
import { optedOutPhoneKeys, whatsappPhoneKey } from '@/lib/whatsapp/broadcastConsent'
import { validatePhoneNumber } from '@/lib/communication/phone'
import { isValidEmail } from '@/lib/registrations/editValidation'
import { memberEmailDelivery, type MemberContactFields } from '@/lib/registrations/memberContact'
import type { RegistrationMemberDoc } from '@/lib/registrations/teamMembers'
import { ledgerRef, ALLOWANCE_USAGE_SUBCOLLECTION } from '@/lib/licensing/serviceAllowanceLedger'
import { CERTIFICATE_EXCLUSION_REASONS, certificateExclusion } from './eligibility'
import { COLLECTIONS } from './constants'
import { addToDeliverySummary, emailState, emptyDeliverySummary, lastProblem, MAX_DELIVERY_TARGETS, whatsappState, type DeliveryChannel, type DeliverySummary, type DeliveryState, type RecipientContact, type RecipientDelivery } from './delivery'
import { certificateStands, toIsoString, type Certificate } from './types'

const BATCH = 300

type Reg = { status?: unknown; paymentStatus?: unknown; organizerUid?: unknown; attendee?: { email?: unknown; phone?: unknown } }
type Member = RegistrationMemberDoc & MemberContactFields

async function readAll<T>(collection: string, ids: string[], fields: string[]): Promise<Map<string, T>> {
  const unique = [...new Set(ids.filter(Boolean))]
  const out = new Map<string, T>()
  for (let i = 0; i < unique.length; i += BATCH) {
    const snaps = await adminDb.getAll(...unique.slice(i, i + BATCH).map(id => adminDb.collection(collection).doc(id)), { fieldMask: fields })
    for (const s of snaps) if (s.exists) out.set(s.id, s.data() as T)
  }
  return out
}

/** The booking holder's own certificate: an ordinary one, or member 1's. The booking's phone is theirs, nobody else's. */
export const isHolderCertificate = (c: Pick<Certificate, 'memberId' | 'registrationId'>): boolean =>
  !c.memberId || c.memberId === `${c.registrationId}_m1`

const lower = (v: unknown) => String(v ?? '').trim().toLowerCase()

function emailContact(c: Certificate, reg: Reg | undefined, member: Member | undefined, suppressed: Set<string>): RecipientContact['email'] {
  const to = lower(c.attendeeEmail)
  if (!to || !isValidEmail(to)) return { ok: false, missing: true, problem: to ? 'The email address is not valid.' : 'No email address.' }
  if (c.memberId) {
    const d = member ? memberEmailDelivery(member) : null
    const own = isHolderCertificate(c) && lower(reg?.attendee?.email) === to
    if (!own && !(d?.ok && d.to === c.attendeeEmail)) return { ok: false, problem: 'This team member has not verified their email or asked to receive it. They can download it in their attendee portal.' }
  }
  if (suppressed.has(to)) return { ok: false, problem: 'Earlier emails to this address were returned or reported as spam.' }
  return { ok: true }
}

function phoneContact(c: Certificate, reg: Reg | undefined, optedOut: Set<string>): RecipientContact['whatsapp'] {
  if (!isHolderCertificate(c)) return { ok: false, problem: 'The phone number of a team member is not verified, so WhatsApp is not used.' }
  const raw = String(reg?.attendee?.phone ?? '').trim()
  const v = raw ? validatePhoneNumber(raw) : null
  if (!v?.valid || !v.normalizedPhone) return { ok: false, missing: true, problem: raw ? 'The phone number is not valid.' : 'No phone number.' }
  const masked = `…${v.normalizedPhone.slice(-4)}`
  const key = whatsappPhoneKey(raw)
  if (key && optedOut.has(key)) return { ok: false, masked, problem: 'They replied STOP to WhatsApp messages.' }
  return { ok: true, masked }
}

/**
 * Certificates from before CERT-P4 carry no WhatsApp state, but generating one could message the attendee then. The
 * message's allowance record says so. Read only for those certificates.
 */
async function earlierWhatsApp(certs: Certificate[]): Promise<Map<string, DeliveryState>> {
  const old = certs.filter(c => c.whatsappStatus === undefined && c.eventId)
  const out = new Map<string, DeliveryState>()
  for (let i = 0; i < old.length; i += BATCH) {
    const part = old.slice(i, i + BATCH)
    const snaps = await adminDb.getAll(...part.map(c => ledgerRef(c.eventId).collection(ALLOWANCE_USAGE_SUBCOLLECTION).doc(`wa_cert_${c.certificateId}`)))
    snaps.forEach((s, n) => { if (s.exists) out.set(part[n].certificateId, s.get('acceptedWamid') ? 'sent' : 'unknown') })
  }
  return out
}

/** A confirmed delivery that has not reached these certificates yet. */
export type QueuedChannels = ReadonlyMap<string, Partial<Record<DeliveryChannel, unknown>>>

/** The contact and delivery state of each certificate, by certificate id. Batched: a few reads per certificate. */
export async function loadDeliveries(certs: Certificate[], queued?: QueuedChannels): Promise<Map<string, RecipientDelivery>> {
  const [regs, members, earlier] = await Promise.all([
    readAll<Reg>('registrations', certs.map(c => c.registrationId), ['status', 'paymentStatus', 'organizerUid', 'attendee']),
    readAll<Member>('registrationMembers', certs.flatMap(c => c.memberId ? [c.memberId] : []), ['email', 'status', 'contactConsent', 'registrationId']),
    earlierWhatsApp(certs),
  ])
  const [suppressed, optedOut] = await Promise.all([
    platformSuppressedEmails(certs.map(c => lower(c.attendeeEmail))),
    optedOutPhoneKeys(certs.filter(isHolderCertificate).map(c => whatsappPhoneKey(String(regs.get(c.registrationId)?.attendee?.phone ?? '')) ?? '')),
  ])
  const out = new Map<string, RecipientDelivery>()
  for (const c of certs) {
    const found = regs.get(c.registrationId)
    const reg = found && found.organizerUid === c.organizerUid ? found : undefined
    const member = c.memberId ? members.get(c.memberId) : undefined
    const exclusion = reg ? certificateExclusion(reg) : null
    const waits = queued?.get(c.certificateId)
    const mail = emailState(c), chat = earlier.get(c.certificateId) ?? whatsappState(c)
    out.set(c.certificateId, {
      contact: {
        excluded: reg ? (exclusion ? CERTIFICATE_EXCLUSION_REASONS[exclusion] : null) : 'The registration no longer exists.',
        email:    emailContact(c, reg, member, suppressed),
        whatsapp: phoneContact(c, reg, optedOut),
      },
      email: {
        state: waits?.email && mail !== 'sending' ? 'queued' : mail, at: toIsoString(c.emailedAt),
        problem: lastProblem(c.emailHistory, mail), attempts: c.emailAttempts ?? 0,
      },
      whatsapp: {
        state: waits?.whatsapp && chat !== 'sending' ? 'queued' : chat, at: toIsoString(c.whatsappAt ?? null),
        problem: lastProblem(c.whatsappHistory, chat) ?? (earlier.get(c.certificateId) === 'unknown' ? 'WhatsApp never confirmed the message sent when this certificate was generated.' : null),
        attempts: c.whatsappAttempts ?? 0,
      },
    })
  }
  return out
}

/**
 * What the event's valid certificates add up to on email and WhatsApp — from the SAME per-channel states the recipient
 * list shows (a WhatsApp sent before CERT-P4 included), so the summary and the rows always agree. Reads only; sends nothing.
 */
export async function summariseDeliveries(eventId: string, organizerUid: string): Promise<DeliverySummary> {
  const s = emptyDeliverySummary()
  let seen = 0
  for await (const batch of eachCertificateBatch(eventId, organizerUid)) {
    const valid = batch.filter(certificateStands)
    const earlier = await earlierWhatsApp(valid)
    for (const c of valid) addToDeliverySummary(s, emailState(c), earlier.get(c.certificateId) ?? whatsappState(c))
    seen += batch.length
    if (seen >= MAX_DELIVERY_TARGETS) { s.truncated = true; break }
  }
  return s
}

/** Every certificate of the event, newest first, a batch at a time. */
export async function* eachCertificateBatch(eventId: string, organizerUid: string, opts: { size?: number; after?: string | null } = {}): AsyncGenerator<Certificate[]> {
  const size = opts.size ?? 500
  const base = adminDb.collection(COLLECTIONS.CERTIFICATES)
    .where('eventId', '==', eventId).where('organizerUid', '==', organizerUid).orderBy('generatedAt', 'desc')
  const from = opts.after ? await adminDb.collection(COLLECTIONS.CERTIFICATES).doc(opts.after).get() : null
  let last = from?.exists ? from : null
  for (;;) {
    const snap = await (last ? base.startAfter(last) : base).limit(size).get()
    if (snap.empty) return
    yield snap.docs.map(d => d.data() as Certificate)
    if (snap.size < size) return
    last = snap.docs[snap.docs.length - 1]
  }
}
