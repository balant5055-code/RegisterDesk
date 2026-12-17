// How the conference page WRITES a place. Display only — the stored venue is never changed.
//
// The shared `venueName` prop already carries the city ("Hall, Bengaluru") and, for a hybrid
// event, is the online platform's name rather than the hall's. The page used to add the city
// again ("Hall, Bengaluru, Bengaluru") and to call a hybrid event's hall "Zoom".

import type { PhysicalVenueConfig } from '@/components/wizard/eventDetailsConfig'

const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()

/**
 * Joins the parts with commas, leaving out a part that is already there as its own piece of the
 * address ("…, Bengaluru, Karnataka 560018" + "Karnataka" + "560018"). Only a WHOLE piece counts,
 * so a city is never dropped because a street happens to contain its name ("Delhi Gate Road").
 */
export function joinPlace(parts: readonly (string | null | undefined)[]): string {
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of parts) {
    const part = raw?.trim().replace(/^[,\s]+|[,\s]+$/g, '')
    if (!part || seen.has(norm(part))) continue
    out.push(part)
    for (const piece of part.split(',')) {
      const p = norm(piece)
      if (!p) continue
      seen.add(p)
      const pin = /^(.*?)\s?(\d{6})$/.exec(p)
      if (pin) {
        seen.add(pin[2]!)
        if (pin[1]) seen.add(pin[1])
      }
    }
  }
  return out.join(', ')
}

/** The hall's own name. An online-only event has none. */
export function hallName(
  venueType: 'physical' | 'online' | 'hybrid', venueName: string, physical?: PhysicalVenueConfig,
): string {
  if (venueType === 'online') return ''
  const name = physical?.name?.trim()
  if (name) return name
  return venueType === 'physical' ? venueName.trim() : physical?.city?.trim() ?? ''
}
