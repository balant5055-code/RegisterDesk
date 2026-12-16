// RD-PRIVREG-01 · what the PUBLIC gate API may say. checkRegistrationGate answers server code with the
// exact counts (checkout and the register page need them); this narrows its answer for anonymous callers.
//
// The event page's own rule is reused (publicAvailability): confirmed counts only with "Show attendee
// count" on, seats left only where the organizer shows remaining seats. A capacity is a count in
// disguise once seats left are known (capacity − remaining), so capacities need BOTH. A Private /
// Invite Only pass is listed nowhere, so its numbers are never given. "allowed", the reason and the
// sold-out state always stay: they are what a legitimate registration needs.

import { publicAvailability } from '@/lib/events/eventPageProps'
import { isPubliclyListedPass } from '@/lib/passes/passAccess'
import type { PassPublic } from '@/components/event-templates/types'
import type { RegistrationGateResult } from './types'

interface GateEvent { pricing?: unknown; eventDetails?: unknown }

export function publicGateResult(
  result: RegistrationGateResult, event: GateEvent | null | undefined, passId: string,
): RegistrationGateResult {
  if (!result.availability) return result
  const pricing = event?.pricing as { passes?: unknown; showRemainingSeats?: unknown } | null | undefined
  const passes  = Array.isArray(pricing?.passes) ? pricing.passes as PassPublic[] : []
  const pass    = passes.find(p => p.id === passId)
  const listed  = !!pass && isPubliclyListedPass(pass)
  const page    = (event?.eventDetails as { publicPage?: { showAttendeeCount?: unknown } } | null | undefined)?.publicPage
  const showCounts = listed && page?.showAttendeeCount === true
  const showSeats  = listed && pass.showRemainingSeats === true && pricing?.showRemainingSeats !== false

  const a = publicAvailability(
    { [passId]: result.availability },
    [{ id: passId, name: '', description: '', price: 0, quantity: null, unlimited: false, showRemainingSeats: showSeats }],
    showCounts,
  )[passId]
  const showCapacity = showCounts && showSeats
  return {
    ...result,
    availability: {
      ...a,
      passCapacity:  showCapacity ? a.passCapacity : null,
      eventCapacity: showCapacity ? a.eventCapacity : null,
    },
  }
}
