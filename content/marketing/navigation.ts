// Phase V1.0.A — Navigation registry (Version 1 scope, data-driven, no JSX).
//
// Solo-founder V1 launch: navigation is intentionally reduced. The navbar lists
// ONLY pages that exist and are in scope — every link resolves to a real page, so
// nothing reachable from the nav 404s. Removed for V1: Resources, Support, the
// Company dropdown, Blog, Docs, Roadmap, Status, Customers, Careers, Help,
// Integrations, and Cookies. Solutions are listed explicitly to
// match the built /solutions/* pages (the SOLUTIONS registry uses different slugs).
//
// The public API was on that removed list and has come back — deliberately, and only after
// the page it points at was made truthful. /platform/api describes three key-gated read
// endpoints, HMAC-signed webhooks and hashed API keys, all shipped; the metadata-platform
// and "API reference" claims it used to carry were removed first, because they were not
// deliverable. The V1 rule is unchanged and is the reason for that order: a nav entry may
// only point at a page that keeps its promises.
//
// Marketing Nav Update (Phase 1): the discovery surfaces (Home, Discover Events,
// Discover Causes) are now exposed at the top level so the event/cause marketplace
// is reachable from the marketing shell. Security and About were removed from the
// top nav (the pages still exist and remain linked from the footer's Company
// column) — registry-only change; the navbar/mega-menu/drawer are untouched.

import type { NavMenu } from '@/lib/marketing/types'

export const PRIMARY_NAV: NavMenu[] = [
  { id: 'home',   title: 'Home',            href: '/' },
  { id: 'events', title: 'Events', href: '/events' },
  { id: 'causes', title: 'Causes', href: '/causes' },
  {
    id: 'solutions', title: 'Solutions', description: 'Built for every event type.',
    groups: [{ id: 'verticals', items: [
      { id: 'sports',      title: 'Sports Events',      description: 'Tournaments, races, check-in, results', iconKey: 'sports',     href: '/solutions/sports' },
      { id: 'conferences', title: 'Conferences',        description: 'Agendas, delegates, badges',            iconKey: 'sessions',   href: '/solutions/conferences' },
      { id: 'schools',     title: 'Schools & Colleges', description: 'Campus events, fests, certificates',    iconKey: 'education',   href: '/solutions/schools' },
      { id: 'corporate',   title: 'Corporate Events',   description: 'Private events, controlled access',     iconKey: 'corporate',  href: '/solutions/corporate' },
      { id: 'fundraisers', title: 'Fundraisers & NGOs', description: 'Donations, 80G receipts, donor CRM',    iconKey: 'fundraiser', href: '/solutions/fundraisers' },
    ] }],
  },
  // SEO-2 (2026-11-10, owner-approved) — the PLATFORM menu: the commercial pages, by what the organizer
  // wants to do. NOT the retired /platform section (tests/unit/platformSectionRemoval): the id is
  // 'product' and every link is a live root-level page. The footer derives only from 'solutions',
  // so the approved 17-link footer ledger is unchanged. Marathon sits here (and on /solutions/sports)
  // rather than in Solutions, which would have added an 18th footer link.
  {
    id: 'product', title: 'Platform', description: 'What you can run on RegisterDesk.',
    groups: [{ id: 'capabilities', items: [
      { id: 'management',   title: 'Event Management',     description: 'Every stage of every event, one workspace', iconKey: 'workspace',    href: '/event-management-software' },
      { id: 'registration', title: 'Event Registration',   description: 'Forms, passes, capacity, attendees',        iconKey: 'registration', href: '/event-registration-platform' },
      { id: 'ticketing',    title: 'Event Ticketing',      description: 'Paid passes, coupons, QR tickets, payouts', iconKey: 'invoice',      href: '/event-ticketing-platform' },
      { id: 'booking',      title: 'Event Booking',        description: 'An event page attendees book from',         iconKey: 'domains',      href: '/event-booking-platform' },
      { id: 'checkin',      title: 'QR Code Check-in',     description: 'Scan tickets at the door, even offline',    iconKey: 'qr',           href: '/qr-code-event-check-in' },
      { id: 'marathon',     title: 'Marathon Registration', description: 'Distances, bibs, timing chips, results',   iconKey: 'sports',       href: '/marathon-registration' },
    ] }],
  },
  { id: 'pricing',  title: 'Pricing',  href: '/pricing' },
  { id: 'contact',  title: 'Contact',  href: '/contact' },
]
