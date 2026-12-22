// How many times an issued certificate can be replaced with another design in place, and what the organizer can do next.
// Pure; used by the server (the authority, lib/certificates/firestore.ts claim + commit) and by the organizer's dialog
// (display only). Nothing a browser sends is ever trusted for these numbers: they are read from the certificate record.
//
// The agreed allowance (owner, 2026-12-21):
//   • replacements 1 and 2 are free, the organizer does them alone;
//   • replacement 3 needs a Super Admin's approval, asked for with a reason (lib/certificates/replacementRequests.ts);
//     an approval allows exactly ONE more replacement, of the certificate in the request.
//   • A 4th or later replacement has NO agreed policy yet. It is refused and can't be requested: nothing here invents one.
//
// Counted per certificate record: in-place design updates only (commitDesignUpdate). Re-making the file in its original
// design, and corrected-name reissues (a new certificate), are not design replacements and are not counted.

export const FREE_DESIGN_REPLACEMENTS = 2
/** The only replacement that can be approved: the one after the free ones. */
export const APPROVABLE_REPLACEMENT = FREE_DESIGN_REPLACEMENTS + 1

export type DesignRequestStatus = 'pending' | 'approved' | 'rejected' | 'used'

/** The certificate's latest approval request, kept on the certificate for the organizer's view. Server-written only. */
export interface DesignRequestRef {
  requestId:       string
  status:          DesignRequestStatus
  reason:          string
  requestedAt:     string
  attempt:         number
  decisionReason?: string
  decidedAt?:      string
}

export interface DesignAllowanceFields {
  designReplacements?:       number
  designReplacementGrants?:  number
  designReplacementRequest?: DesignRequestRef | null
}

export type DesignAllowanceState =
  | 'free'               // a free replacement is left
  | 'approved'           // the approved extra replacement is available
  | 'needs_request'      // the free ones are used: ask for approval
  | 'pending'            // asked; waiting for a Super Admin
  | 'rejected'           // asked and refused (the reason is shown); may ask again
  | 'no_policy'          // the approved one was used too: a 4th has no agreed policy

export interface DesignAllowance {
  used:          number
  granted:       number
  remainingFree: number
  canReplace:    boolean
  canRequest:    boolean
  state:         DesignAllowanceState
  request:       DesignRequestRef | null
}

const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0)

export function designAllowance(c: DesignAllowanceFields): DesignAllowance {
  const used = n(c.designReplacements)
  const granted = Math.min(n(c.designReplacementGrants), 1)            // one approval exists in the agreed flow
  const request = c.designReplacementRequest ?? null
  const remainingFree = Math.max(0, FREE_DESIGN_REPLACEMENTS - used)
  const base = { used, granted, remainingFree, request }
  if (remainingFree > 0) return { ...base, canReplace: true, canRequest: false, state: 'free' }
  if (used === FREE_DESIGN_REPLACEMENTS && granted === 1) return { ...base, canReplace: true, canRequest: false, state: 'approved' }
  if (used === FREE_DESIGN_REPLACEMENTS && granted === 0) {
    if (request?.status === 'pending') return { ...base, canReplace: false, canRequest: false, state: 'pending' }
    if (request?.status === 'rejected') return { ...base, canReplace: false, canRequest: true, state: 'rejected' }
    return { ...base, canReplace: false, canRequest: true, state: 'needs_request' }
  }
  return { ...base, canReplace: false, canRequest: false, state: 'no_policy' }
}

export const DESIGN_REPLACEMENT_LIMIT_CODE = 'DESIGN_REPLACEMENT_LIMIT'

/** Why a replacement is refused, in the organizer's words. Null when it is allowed. */
export function designAllowanceRefusal(a: DesignAllowance): string | null {
  switch (a.state) {
    case 'free': case 'approved': return null
    case 'needs_request': return `This certificate has used its ${FREE_DESIGN_REPLACEMENTS} free design replacements. Ask for approval to replace its design once more.`
    case 'pending': return 'Your request to replace this certificate’s design again is waiting for approval. Nothing can be replaced until it is approved.'
    case 'rejected': return `Your request to replace this certificate’s design again was not approved${a.request?.decisionReason ? `: ${a.request.decisionReason}` : '.'}`
    case 'no_policy': return 'This certificate has used all the design replacements available to it. Contact support if it needs another change.'
  }
}

/** One line for the organizer: how many replacements are left, or where the approval stands. */
export function designAllowanceSummary(a: DesignAllowance): string {
  switch (a.state) {
    case 'free': return `${a.remainingFree} of ${FREE_DESIGN_REPLACEMENTS} free design replacements left for this certificate.`
    case 'approved': return 'Approved: this certificate can be replaced with another design one more time.'
    default: return designAllowanceRefusal(a)!
  }
}

export const DESIGN_REQUEST_STATUS_LABEL: Readonly<Record<DesignRequestStatus, string>> = {
  pending: 'Pending', approved: 'Approved', rejected: 'Rejected', used: 'Approved · used',
}

export const DESIGN_REQUEST_REASON_MIN = 5
export const DESIGN_REQUEST_REASON_MAX = 500
export const DESIGN_DECISION_REASON_MIN = 3
export const DESIGN_DECISION_REASON_MAX = 500
