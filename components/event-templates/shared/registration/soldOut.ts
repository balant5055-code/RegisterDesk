// When an event page may call itself "Sold out". Display only — the seat numbers, the sale window and
// the registration gate are decided on the server and are not touched here.
import type { PassAvailability } from '@/lib/registrations/types'
import type { PassPublic } from '@/components/event-templates/types'

/**
 * True only when there IS a public pass and EVERY one of them is sold out. One pass with seats left,
 * one whose sale has not started yet, or one with no seat information keeps the page as it was; so
 * does an event with no public pass (that is the private / invite-only / "coming soon" notice).
 */
export function allPassesSoldOut(
  passes: readonly Pick<PassPublic, 'id' | 'status'>[],
  availability: Record<string, Pick<PassAvailability, 'status'> | undefined>,
): boolean {
  const active = passes.filter(p => p.status !== 'inactive')
  return active.length > 0 && active.every(p => availability[p.id]?.status === 'sold_out')
}
