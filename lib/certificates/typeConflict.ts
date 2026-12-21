// Would this run give someone a SECOND certificate, of another type? Server-only.
//
// A certificate is unique per participant AND type, so running "Winner" after "Participation" issues a full second set and
// uses the credits again. That can be intended, so it is not blocked: the organizer is told and must confirm.

import { adminDb } from '@/lib/firebase/admin'
import { buildAssignmentContext, evaluateRule, type AssignmentRule } from './assignment'
import { CERTIFICATE_TYPES, CERTIFICATE_TYPE_LABELS, COLLECTIONS, FIRESTORE_IN_LIMIT } from './constants'
import { DIFFERENT_TYPE_CODE } from './generationConfirm'
import { certificateExclusion } from './eligibility'
import { certificateStands, type CertificateJob, type CertificateType } from './types'
import type { RegistrationDocument } from '@/lib/registrations/types'

/** Beyond this many certificates of other types the exact count is not worked out; the answer is "at least". */
const SCAN_MAX = 1000

export interface TypeConflict {
  /** Participants in this run who hold another type and not this one. */
  participants: number
  atLeast:      boolean
  types:        CertificateType[]
  /** A run for another type has not finished, so its certificates cannot be counted yet. */
  runningOtherType: boolean
}

const chunks = <T>(a: T[], n: number): T[][] => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n))

/** `valid` — neither revoked nor replaced. A replaced one is not the participant's certificate at all. */
type Held = { registrationId: string; type: CertificateType; valid: boolean; replaced: boolean }
const held = (d: FirebaseFirestore.QueryDocumentSnapshot): Held =>
  ({ registrationId: d.get('registrationId'), type: d.get('certificateType'), valid: certificateStands({ status: d.get('status') }), replaced: d.get('status') === 'replaced' })

export async function findTypeConflict(args: {
  organizerUid: string; eventId: string; eventSlug: string; certificateType: CertificateType
  scope: CertificateJob['scope']; registrationIds: string[] | null; programFilter: AssignmentRule | null
  /** The type each participant would get, when the event's programs decide it. Absent ⇒ `certificateType` for everyone. */
  typeFor?: (reg: RegistrationDocument) => CertificateType
}): Promise<TypeConflict | null> {
  const certs = adminDb.collection(COLLECTIONS.CERTIFICATES).where('eventId', '==', args.eventId).where('organizerUid', '==', args.organizerUid)
  const byRegistration = async (ids: string[]): Promise<Held[]> =>
    (await Promise.all(chunks(ids, FIRESTORE_IN_LIMIT).map(c => certs.where('registrationId', 'in', c).get()))).flatMap(s => s.docs.map(held))

  type RegSnap = RegistrationDocument & { memberCheckin?: { admitted?: number } }
  const loadRegs = async (ids: string[]) =>
    (await Promise.all(chunks(ids, 300).map(c => adminDb.getAll(...c.map(id => adminDb.collection('registrations').doc(id)))))).flat()
  const wanted = new Map<string, CertificateType>()
  const want = (id: string) => wanted.get(id) ?? args.certificateType

  let all: Held[]
  let atLeast = false
  if (args.registrationIds) {
    atLeast = args.registrationIds.length > SCAN_MAX
    const ids = args.registrationIds.slice(0, SCAN_MAX)
    if (args.typeFor) for (const s of await loadRegs(ids)) if (s.exists) wanted.set(s.id, args.typeFor(s.data() as RegSnap))
    all = await byRegistration(ids)
  } else {
    const others = CERTIFICATE_TYPES.filter(t => t !== args.certificateType)
    const snap = await (args.typeFor ? certs : certs.where('certificateType', 'in', others)).limit(SCAN_MAX + 1).get()
    atLeast = snap.size > SCAN_MAX
    const ids = [...new Set(snap.docs.slice(0, SCAN_MAX).map(held).filter(c => c.valid).map(c => c.registrationId))]
    // Only the participants this run would reach.
    const reached = (await loadRegs(ids)).filter(s => {
      const r = s.data() as RegSnap | undefined
      if (!r || r.organizerUid !== args.organizerUid || r.eventSlug !== args.eventSlug || certificateExclusion(r)) return false
      if (args.typeFor) wanted.set(s.id, args.typeFor(r))
      if (args.scope === 'checked_in' && r.checkedIn !== true && !((r.memberCheckin?.admitted ?? 0) > 0)) return false
      return !args.programFilter || evaluateRule(args.programFilter, buildAssignmentContext(r))
    }).map(s => s.id)
    all = reached.length ? await byRegistration(reached) : []
  }

  const hasThisType = new Set(all.filter(c => c.type === want(c.registrationId) && !c.replaced).map(c => c.registrationId))
  const other = all.filter(c => c.type !== want(c.registrationId) && c.valid && !hasThisType.has(c.registrationId))
  const active = await adminDb.collection(COLLECTIONS.JOBS).where('eventId', '==', args.eventId).where('status', 'in', ['pending', 'processing']).limit(20).get()
  const runningOtherType = active.docs.some(d => d.get('organizerUid') === args.organizerUid && d.get('certificateType') !== args.certificateType && !args.typeFor)

  const participants = new Set(other.map(c => c.registrationId)).size
  if (!participants && !runningOtherType) return null
  return { participants, atLeast, types: [...new Set(other.map(c => c.type))], runningOtherType }
}

/** The 409 body: what is already there, and what confirming does. */
export function typeConflictBody(c: TypeConflict, type: CertificateType, byProgram = false) {
  const wanted = byProgram ? 'their program’s' : CERTIFICATE_TYPE_LABELS[type]
  const error = c.participants
    ? `${c.atLeast ? 'At least ' : ''}${c.participants.toLocaleString('en-IN')} participant${c.participants === 1 ? ' already has a certificate' : 's already have a certificate'} of another type (${c.types.map(t => CERTIFICATE_TYPE_LABELS[t]).join(', ')}). Generating ${wanted} certificates gives them a second one and uses another credit for each.`
    : `A generation run for another certificate type is still in progress. Generating ${wanted} certificates now can give the same participants a second certificate and use another credit for each.`
  return { error, code: DIFFERENT_TYPE_CODE, conflict: c }
}
