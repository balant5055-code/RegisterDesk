// M2-9 · #2 — ONE place for the attendee portal's browser titles.
//
// Every attendee page is a Client Component, so it cannot export `metadata` itself. Each route segment therefore has a
// tiny Server `layout.tsx` that only exports `attendeePageMetadata(<page>)` and renders its children unchanged. The
// root layout's title is a plain string (no template), so each segment's title replaces it whole.
//
// Rules: every title is static and generic — no event name, registration id, email or any other attendee data (the
// detail page's title is the same for every registration, including "not found"); every page stays noIndex; the
// canonical path never carries a registration id.

import type { Metadata } from 'next'
import { buildMetadata } from '@/lib/marketing/seo'

export const ATTENDEE_PAGES = {
  dashboard:     { title: 'Attendee Dashboard | RegisterDesk',   path: '/attendee',               description: 'Your registrations, tickets, donations and certificates at a glance.' },
  registrations: { title: 'My Registrations | RegisterDesk',     path: '/attendee/registrations', description: 'Every event you have registered for.' },
  registration:  { title: 'Registration Details | RegisterDesk', path: '/attendee/registrations', description: 'The details of one of your registrations.' },
  tickets:       { title: 'My Tickets | RegisterDesk',           path: '/attendee/tickets',       description: 'Download tickets for your confirmed registrations.' },
  donations:     { title: 'My Donations | RegisterDesk',         path: '/attendee/donations',     description: 'Your giving history and receipts.' },
  certificates:  { title: 'My Certificates | RegisterDesk',      path: '/attendee/certificates',  description: 'Download and verify the certificates you have earned.' },
  login:         { title: 'Attendee Login | RegisterDesk',       path: '/attendee/login',         description: 'Sign in with a one-time code sent to your email.' },
  // Attendee Auth Batch B — explicit, optional account creation.
  signup:        { title: 'Create Attendee Account | RegisterDesk', path: '/attendee/signup',     description: 'Create an optional attendee account with a one-time code sent to your email.' },
  // Attendee Auth Batch C — optional password: request a reset link, then choose a new password.
  forgot:        { title: 'Reset Attendee Password | RegisterDesk', path: '/attendee/forgot',     description: 'Get a secure link to reset your attendee account password.' },
  reset:         { title: 'Choose New Password | RegisterDesk',     path: '/attendee/reset',      description: 'Choose a new password for your attendee account.' },
} as const

export type AttendeePage = keyof typeof ATTENDEE_PAGES

/** The metadata a segment layout exports. Always noIndex — the portal is private by nature. */
export function attendeePageMetadata(page: AttendeePage): Metadata {
  const p = ATTENDEE_PAGES[page]
  return buildMetadata({ title: p.title, description: p.description, path: p.path, noIndex: true })
}
