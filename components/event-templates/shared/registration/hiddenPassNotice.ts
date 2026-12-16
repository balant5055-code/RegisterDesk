// RD-PRIVREG-01 · what an event page says in place of "passes coming soon" when its passes exist but are
// only reachable by a direct link or an invitation. Driven by two booleans (EventDetailProps.hiddenPasses),
// so no hidden pass's name, id, price or code can appear. Same wording as the registration page.

import { HIDDEN_PASS_NOTICES } from '@/lib/passes/passAccess'
import type { PassPublic } from '@/components/event-templates/types'

export type HiddenPasses = { linkOnly: boolean; inviteOnly: boolean }

/** Null when the page should keep its own empty state: a public pass exists, or nothing is on sale. */
export function hiddenPassNotice(
  passes: readonly PassPublic[], hidden: HiddenPasses | undefined,
): { title: string; body: string } | null {
  if (passes.some(p => p.status !== 'inactive')) return null
  if (hidden?.linkOnly)   return HIDDEN_PASS_NOTICES.link_only
  if (hidden?.inviteOnly) return HIDDEN_PASS_NOTICES.invite_only
  return null
}
