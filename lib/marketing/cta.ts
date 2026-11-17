// Phase P.1.3 — Marketing CTA registry.
//
// Every call-to-action is defined ONCE here and referenced by key, so pages never
// hardcode labels/links. Targets point at real app routes (via ROUTES) where they
// exist; the rest point at the approved P.1.1 information architecture (marketing
// pages built in later phases). No business logic.

import { ROUTES } from '@/config/navigation'

export type CtaVariant = 'primary' | 'secondary' | 'outline' | 'ghost' | 'gradient'

export interface Cta {
  label:    string
  href:     string
  variant:  CtaVariant
  external?: boolean
}

export const CTAS = {
  startFree:    { label: 'Start free',          href: ROUTES.NEW_EVENT, variant: 'primary' },
  createEvent:  { label: 'Create your event',   href: ROUTES.NEW_EVENT, variant: 'primary' },
  bookDemo:     { label: 'Book a demo',         href: '/contact',       variant: 'outline' },
  contactSales: { label: 'Contact sales',       href: '/contact',       variant: 'outline' },
  viewPricing:  { label: 'See pricing',         href: '/pricing',       variant: 'outline' },
  exploreEvents:{ label: 'Discover events',     href: ROUTES.EVENTS,    variant: 'ghost'   },
  // `readDocs` is gone with /resources. It pointed at that page, and by the end its only
  // caller WAS that page's own hero — a CTA labelled "Read the docs" that took you to the
  // page you were already on, which listed no docs because its grid read a PRIMARY_NAV
  // group that never existed. There is no documentation to link to yet; when there is,
  // add the key back pointing at the real destination rather than at a placeholder.
  login:        { label: 'Log in',              href: ROUTES.LOGIN,     variant: 'ghost'   },
} as const satisfies Record<string, Cta>

export type CtaKey = keyof typeof CTAS

export function getCta(key: CtaKey): Cta {
  return CTAS[key]
}

/**
 * RD-SEO-07 — the `prefetch` value for a public-page link. A link INTO the signed-in app (sign-in, the
 * dashboard, admin, the gate) returns false: those routes are static, so Next would prefetch their whole
 * client bundle as soon as the link scrolled into view — and that bundle is the organizer session
 * (AuthProvider → Firebase Auth + Firestore), which the public page would then download and START.
 * The link itself is unchanged; the route loads when it is clicked. Every other link keeps the default.
 */
// The attendee sign-in and reset pages are included for the same reason: their bundle is the separate
// 'rd-attendee' Firebase Auth app, which a public page must not download either.
const APP_ENTRY = new RegExp('^/(login|dashboard|admin|staff|ops|forgot-password|verify-email|welcome|attendee/login|attendee/reset)(?:[/?#]|$)')

export function appEntryPrefetch(href: string): false | undefined {
  return APP_ENTRY.test(href) ? false : undefined
}
