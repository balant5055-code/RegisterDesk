// The eligibility review shown BEFORE generation. Server-only, READ-ONLY: it creates, reserves and sends nothing.
//
// It asks the questions generation asks, with the same code: certificateExclusion (may this registration get one),
// programFor (which design and type), memberCertificateTargets (who on a team), and the participant's existing
// certificates. Registrations are read a page at a time. The summary reads up to SUMMARY_MAX of them and is exact; a
// larger event is counted with aggregates instead and says so (`exact: false`).

import { FieldPath } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import type { RegistrationDocument } from '@/lib/registrations/types'
import type { AssignmentRule } from './assignment'
import { COLLECTIONS } from './constants'
import { certificateExclusion, type ReviewGroup } from './eligibility'
import { countScopeTotal } from './jobs'
import { memberCertificateTargets } from './memberCertificates'
import { programFor, usableProgramTemplates } from './programs'
import type { Certificate, CertificateType } from './types'

export const SUMMARY_MAX = 1000
const READ_PAGE = 200
const ROWS_PAGE = 50
/** A filtered list looks through at most this many registrations per request, then hands back a cursor. */
const ROWS_SCAN_MAX = 600

export interface ReviewArgs {
  eventId: string; eventSlug: string; organizerUid: string
  scope: 'all' | 'checked_in'
  certificateType: CertificateType
  activeTemplateId: string | null
  /** null ⇒ the event has no programs, or the organizer chose one type for everyone. */
  rules: AssignmentRule[] | null
}

export interface ReviewRow {
  registrationId: string
  memberId?:      string
  name:           string
  passName:       string
  ticketCode:     string
  group:          ReviewGroup
  certificateType: CertificateType
  /** The program that decided the design and type; null ⇒ the active template. */
  program:        string | null
  templateId:     string | null
  /** Valid certificates of ANOTHER type this participant already holds. */
  otherTypes:     CertificateType[]
}

export interface ReviewSummary {
  exact:         boolean
  registrations: number
  groups:        Partial<Record<ReviewGroup, number>>
  /** What the eligible participants would be issued with. Counts are null when the summary is not exact. */
  designs:       { templateId: string | null; certificateType: CertificateType; count: number | null }[]
  /** Eligible participants who already hold a valid certificate of another type. Null when not exact. */
  holdOtherType: number | null
}

type Reg = RegistrationDocument & { id: string }
const registrations = (a: ReviewArgs) =>
  adminDb.collection('registrations').where('organizerUid', '==', a.organizerUid).where('eventSlug', '==', a.eventSlug)
const certificates = (a: ReviewArgs) =>
  adminDb.collection(COLLECTIONS.CERTIFICATES).where('eventId', '==', a.eventId).where('organizerUid', '==', a.organizerUid)

async function classify(a: ReviewArgs, regs: Reg[], usable: Set<string>): Promise<ReviewRow[]> {
  // Existing certificates of those who could get one. 20 ids per query: Firestore's limit counts every filter.
  const ids = regs.filter(r => !certificateExclusion(r)).map(r => r.id)
  const held = new Map<string, Certificate[]>()
  const chunks = Array.from({ length: Math.ceil(ids.length / 20) }, (_, i) => ids.slice(i * 20, i * 20 + 20))
  for (const snap of await Promise.all(chunks.map(c => certificates(a).where('registrationId', 'in', c).get()))) {
    for (const d of snap.docs) {
      const c = d.data() as Certificate
      if (c.status !== 'replaced') held.set(c.registrationId, [...held.get(c.registrationId) ?? [], c])
    }
  }
  type Who = { memberId: string; name: string; ticketCode: string }
  return (await Promise.all(regs.map(async (r): Promise<ReviewRow[]> => {
    const p = programFor(a.rules, r, { templateId: a.activeTemplateId ?? '', certificateType: a.certificateType }, id => usable.has(id))
    const row = (group: ReviewGroup, who?: Who, others: CertificateType[] = []): ReviewRow => ({
      registrationId: r.id, ...(who ? { memberId: who.memberId } : {}),
      name: who?.name ?? r.attendee?.name ?? '', passName: r.passName ?? '', ticketCode: who?.ticketCode ?? r.ticketCode ?? '',
      group, certificateType: p.certificateType, templateId: p.templateId || null, otherTypes: others,
      program: p.matchedRuleId ? (a.rules?.find(x => x.id === p.matchedRuleId)?.label || 'Program') : null,
    })
    const excluded = certificateExclusion(r)
    if (excluded) return [row(excluded)]

    const judge = (who?: Who): ReviewRow => {
      const own = (held.get(r.id) ?? []).filter(c => (c.memberId ?? null) === (who?.memberId ?? null))
      const same = own.filter(c => c.certificateType === p.certificateType)
      if (same.length) return row(same.some(c => c.status !== 'revoked') ? 'already_issued' : 'revoked', who)
      return row('eligible', who, [...new Set(own.filter(c => c.status !== 'revoked').map(c => c.certificateType))])
    }
    const members = await memberCertificateTargets(r.id, r, { requireAttendance: a.scope === 'checked_in' })
    if (members) return members.length ? members.map(judge) : [row(a.scope === 'checked_in' ? 'not_checked_in' : 'team_incomplete')]
    if (a.scope === 'checked_in' && (r as { checkedIn?: boolean }).checkedIn !== true) return [row('not_checked_in')]
    return [judge()]
  }))).flat()
}

async function readPage(a: ReviewArgs, after: string | null, limit: number): Promise<Reg[]> {
  let q = registrations(a).orderBy(FieldPath.documentId())
  if (after) q = q.startAfter(after)
  return (await q.limit(limit).get()).docs.map(d => ({ ...(d.data() as RegistrationDocument), id: d.id }))
}

/** One page of people, optionally of one group only. `nextCursor` null ⇒ the end. */
export async function reviewRows(
  a: ReviewArgs, opts: { group?: ReviewGroup | null; cursor?: string | null },
): Promise<{ rows: ReviewRow[]; nextCursor: string | null }> {
  const usable = await usableProgramTemplates(a.rules, a.eventId, a.organizerUid)
  const rows: ReviewRow[] = []
  let cursor = opts.cursor ?? null
  for (let read = 0; read < ROWS_SCAN_MAX && rows.length < ROWS_PAGE;) {
    const regs = await readPage(a, cursor, ROWS_PAGE)
    rows.push(...(await classify(a, regs, usable)).filter(r => !opts.group || r.group === opts.group))
    if (regs.length < ROWS_PAGE) return { rows, nextCursor: null }
    cursor = regs[regs.length - 1].id
    read += regs.length
  }
  return { rows, nextCursor: cursor }
}

/**
 * The review groups of named registrations (a "Selected" or "Single" run): the same classification as the summary.
 * A registration of another organizer or event is not counted at all.
 */
export async function reviewIds(a: ReviewArgs, ids: readonly string[]): Promise<Partial<Record<ReviewGroup, number>>> {
  const unique = [...new Set(ids)]
  const usable = await usableProgramTemplates(a.rules, a.eventId, a.organizerUid)
  const groups: Partial<Record<ReviewGroup, number>> = {}
  for (let i = 0; i < unique.length; i += READ_PAGE) {
    const snaps = await adminDb.getAll(...unique.slice(i, i + READ_PAGE).map(id => adminDb.collection('registrations').doc(id)))
    const regs = snaps.filter(s => s.exists).map(s => ({ ...(s.data() as RegistrationDocument), id: s.id }))
      .filter(r => r.organizerUid === a.organizerUid && r.eventSlug === a.eventSlug)
    for (const r of await classify(a, regs, usable)) groups[r.group] = (groups[r.group] ?? 0) + 1
  }
  return groups
}

const count = async (q: FirebaseFirestore.Query) => (await q.count().get()).data().count

export async function reviewSummary(a: ReviewArgs): Promise<ReviewSummary> {
  const total = await count(registrations(a))
  if (total > SUMMARY_MAX) return estimate(a, total)

  const usable = await usableProgramTemplates(a.rules, a.eventId, a.organizerUid)
  const groups: ReviewSummary['groups'] = {}
  const designs = new Map<string, { templateId: string | null; certificateType: CertificateType; count: number }>()
  let holdOtherType = 0
  let read = 0
  let cursor: string | null = null
  while (read <= SUMMARY_MAX) {
    const regs: Reg[] = await readPage(a, cursor, READ_PAGE)
    read += regs.length
    for (const r of await classify(a, regs, usable)) {
      groups[r.group] = (groups[r.group] ?? 0) + 1
      if (r.group !== 'eligible') continue
      if (r.otherTypes.length) holdOtherType++
      const key = `${r.templateId}|${r.certificateType}`
      const d = designs.get(key) ?? { templateId: r.templateId, certificateType: r.certificateType, count: 0 }
      d.count++
      designs.set(key, d)
    }
    if (regs.length < READ_PAGE) break
    cursor = regs[regs.length - 1].id
  }
  return { exact: true, registrations: read, groups, designs: [...designs.values()], holdOtherType }
}

/** Too many to read one by one: counted. Programs can give one person a type the count cannot see, hence "about". */
async function estimate(a: ReviewArgs, total: number): Promise<ReviewSummary> {
  const regs = registrations(a)
  const byStatus = (s: string) => count(regs.where('status', '==', s))
  const confirmed = regs.where('status', '==', 'confirmed')
  const certs = a.rules ? certificates(a) : certificates(a).where('certificateType', '==', a.certificateType)
  const usable = await usableProgramTemplates(a.rules, a.eventId, a.organizerUid)
  const [cancelled, rejected, waitlisted, awaiting, refunded, pending, targets, everyCert, replaced, revoked] = await Promise.all([
    byStatus('cancelled'), byStatus('rejected'), byStatus('waitlisted'), byStatus('pending'),
    count(confirmed.where('paymentStatus', '==', 'refunded')), count(confirmed.where('paymentStatus', '==', 'pending')),
    countScopeTotal(a.organizerUid, a.eventSlug, a.scope),
    count(certs), count(certs.where('status', '==', 'replaced')), count(certs.where('status', '==', 'revoked')),
  ])
  const issued = Math.max(0, everyCert - replaced - revoked)
  const designs = [
    { templateId: a.activeTemplateId, certificateType: a.certificateType, count: null },
    ...(a.rules ?? []).filter(r => usable.has(r.templateId)).map(r => ({ templateId: r.templateId, certificateType: r.certificateType ?? a.certificateType, count: null })),
  ]
  return {
    exact: false, registrations: total, holdOtherType: null,
    groups: {
      eligible: Math.max(0, targets - refunded - pending - issued - revoked), already_issued: issued, revoked,
      payment_pending: pending, cancelled, rejected, refunded, waitlisted, awaiting_approval: awaiting,
    },
    designs: [...new Map(designs.map(d => [`${d.templateId}|${d.certificateType}`, d])).values()],
  }
}
