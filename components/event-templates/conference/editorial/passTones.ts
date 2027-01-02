// RD-CONF-PASS-01 · the Conference pass palette — coordinated jewel tones for the delegate badges.
//
// WHY. Every pass that was not "featured" painted its lanyard, header and button `bg-hero-ink` (#0B1533), so a
// nine-pass conference read as eight identical navy badges beside one gradient badge. There is no pass colour
// or pass category in the data model, and this adds none: the tone is DERIVED from what the page already has —
// the price. (Pass names are free text, so a name-based guess would mislabel real events.)
//
// THE RULE (pure, deterministic, tie-aware — equal prices always share a tone; listing order never matters):
//   • a free pass                              → Forest
//   • paid passes, ranked by DISTINCT price level (the displayed price, early-bird included):
//       – one level only                       → Royal Indigo
//       – the single highest level             → Bronze / Gold  (the premium top of the range)
//       – every other level, lowest first      → Deep Navy, Burgundy, Royal Indigo, Plum, Deep Teal, then repeating
//   • the organiser's featured pass keeps the RegisterDesk action gradient (applied by the card, not here).
//   • availability NEVER changes the tone (owner, 2027-01-02): a sold-out or closed pass keeps its colour and
//     says so with a status label and a disabled stub — never by dimming text or greying the badge.
//
//   e.g. ₹999 · ₹1,999 · ₹2,499 · ₹4,999 · ₹9,999 · ₹10,999 → Navy · Burgundy · Indigo · Plum · Teal · Bronze.
//
// CONTRAST. Every header carries white text (the price, the name) and 85%-white labels; each tint carries
// --hero-ink / --hero-ink-soft body text and a tone-coloured check icon or status text. The test suite
// (tests/unit/conferencePassCards.test.ts) asserts WCAG AA (4.5:1) for all of it, so a tone that fails cannot be
// added silently.

export type PassToneKey = 'navy' | 'burgundy' | 'indigo' | 'plum' | 'teal' | 'bronze' | 'forest'

export interface PassTone {
  key:    PassToneKey
  /** Badge header, lanyard straps and the call-to-action button. White text sits on it. */
  header: string
  /** The soft matching wash behind the benefit checks and on an unavailable pass's stub. */
  tint:   string
}

export const PASS_TONES: Readonly<Record<PassToneKey, PassTone>> = Object.freeze({
  navy:     { key: 'navy',     header: '#1B2A4E', tint: '#EBEEF5' },
  burgundy: { key: 'burgundy', header: '#7A1F3D', tint: '#F8ECEF' },
  indigo:   { key: 'indigo',   header: '#3B35A8', tint: '#EEEDFB' },
  plum:     { key: 'plum',     header: '#5A2D6E', tint: '#F4EDF7' },
  teal:     { key: 'teal',     header: '#0F5560', tint: '#E8F3F3' },
  bronze:   { key: 'bronze',   header: '#6E4F22', tint: '#F6F0E6' },
  forest:   { key: 'forest',   header: '#1F5236', tint: '#EAF3EE' },
})

/** Paid levels below the top, lowest first. Bronze is reserved for the top; Forest for free passes. */
export const PAID_TONE_SEQUENCE: readonly PassToneKey[] = Object.freeze(['navy', 'burgundy', 'indigo', 'plum', 'teal'] as const)

/** The opacity of the small labels on a badge header (e.g. "Pass 01", the price note). AA on every tone. */
export const HEADER_LABEL_ALPHA = 0.85

export interface TonedPass { id: string; price: number; free: boolean }

/** PURE — a tone key per pass id. The featured-gradient override is the caller's (see PassCard). */
export function assignPassTones(passes: readonly TonedPass[]): Map<string, PassToneKey> {
  const out = new Map<string, PassToneKey>()
  const isPaid = (p: TonedPass) => !p.free && Number.isFinite(p.price) && p.price > 0
  const levels = [...new Set(passes.filter(isPaid).map(p => p.price))].sort((a, b) => a - b)
  const toneForLevel = (li: number): PassToneKey => {
    if (levels.length === 1) return 'indigo'
    if (li === levels.length - 1) return 'bronze'
    return PAID_TONE_SEQUENCE[li % PAID_TONE_SEQUENCE.length]
  }
  for (const p of passes) out.set(p.id, isPaid(p) ? toneForLevel(levels.indexOf(p.price)) : 'forest')
  return out
}
