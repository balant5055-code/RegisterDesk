// RD-SEO-B — the root-level commercial landing pages (CONFIG ONLY); B2 added three operations pages.
// SEO-2 (2026-11-10) — consolidated 8 → 6 before first deploy: /event-hosting-platform merged into
// /event-booking-platform and /event-attendee-management into /event-registration-platform. Neither
// URL was ever deployed, so no redirect exists for them (there is no search history to carry).
//
// Rendered by the existing SolutionPage renderer (components/marketing/solutions), so they share
// one visual language with /solutions/*. Every capability named here is one the platform ships
// and the pricing page already lists; nothing is promised that a feature flag keeps off
// (waitlists, SMS, push, the WhatsApp inbox). No fee figure is typed here — prices are live
// configuration, so the copy points at /pricing instead.
//
// ═══ ONE INTENT PER PAGE — so the six never compete for the same query ═══════
//   /event-management-software    the WHOLE lifecycle in one workspace (organizer + team)   ┐ the three
//   /event-registration-platform  COLLECTING registrations AND managing attendees after   │ equal
//   /event-ticketing-platform     SELLING: paid passes, coupons, payments, QR tickets, payouts ┘ pillars
//   /event-booking-platform       the EVENT PAGE and the attendee's booking journey on it
//   /qr-code-event-check-in       the DOOR: scanning tickets, offline, staff, session check-in (B2)
//   /marathon-registration        RACES: distances, bibs, timing chips, results (B2) — /solutions/sports
//                                 stays the broad sports-events page
// Each page names the others as related pages, by that distinction, so the internal links
// tell a crawler which page answers which question.
//
// RD-SEO-8E (2026-11-17) — re-verified against the code (SEO-09 / SEO-21):
//   • REMOVED "approved email list" as an access option — since the G1 guest-registration rule
//     (2026-11-16) an approved-contact list is stored but NOT enforced (lib/events/eventPageProps maps
//     it to 'open'). Invite codes ARE enforced (lib/registrations/gate) and stay.
//   • REMOVED session check-in — /api/checkin/session exists but no screen calls it; the check-in
//     workspace scans entry only. Per-session counts are not something an organizer can produce.
//   • No FAQ here repeats a question /support already answers (content/marketing/faq.ts) — each
//     page's questions are about ITS intent.

import type { SolutionPageConfig } from '@/content/marketing/solution-pages'

const CTA = (headline: string, subheadline: string): SolutionPageConfig['cta'] => ({
  headline, subheadline, primaryCta: 'startFree', secondaryCta: 'viewPricing',
})

/** The cross-links, each described by the question its page answers. */
const LINK = {
  management:   { label: 'Event management software',   href: '/event-management-software',   description: 'Run every stage of an event — and many events — from one workspace.' },
  registration: { label: 'Event registration platform', href: '/event-registration-platform', description: 'Registration forms, passes and capacity — then manage every attendee in one list.' },
  ticketing:    { label: 'Event ticketing platform',    href: '/event-ticketing-platform',    description: 'Sell paid passes online with coupons, QR tickets and payouts.' },
  booking:      { label: 'Event booking platform',      href: '/event-booking-platform',      description: 'An event page people can find and share, and book from on their phone.' },
  pricing:      { label: 'Pricing',                     href: '/pricing',                     description: 'Free to create and publish an event; see how capacity is charged.' },
  // RD-SEO-B2 — the three operations pages, and the existing pages they connect to.
  checkin:      { label: 'QR code event check-in',      href: '/qr-code-event-check-in',      description: 'Scan tickets at the door, even offline, and see who has arrived.' },
  marathon:     { label: 'Marathon registration',       href: '/marathon-registration',       description: 'Race entries by distance, bibs, timing chips, results and finisher badges.' },
  sports:       { label: 'Sports events',               href: '/solutions/sports',            description: 'Tournaments, races and multi-sport events across disciplines.' },
  conferences:  { label: 'Conferences',                 href: '/solutions/conferences',       description: 'Delegate passes, a multi-track agenda, badges and certificates.' },
  results:      { label: 'Published race results',      href: '/results',                     description: 'See how official results look to runners and spectators.' },
} as const

const related = (...links: (typeof LINK)[keyof typeof LINK][]): SolutionPageConfig['related'] => ({
  eyebrow: 'Keep exploring', title: 'Related pages', links: [...links],
})

export const COMMERCIAL_PAGES = {
  // ─── /event-management-software ─────────────────────────────────────────────
  management: {
    slug: 'event-management-software', path: '/event-management-software',
    breadcrumbLabel: 'Event Management Software',
    seo: {
      title:       'Event Management Software for Organizers in India | RegisterDesk',
      description: 'Event management software that runs every stage in one workspace — event pages, registration, ticketing, check-in, certificates and reports. Free to create events.',
    },
    hero: {
      eyebrow: 'Event management software',
      headline: 'Event management software for every stage of your event',
      subheadline: 'Plan, publish, register, sell, check in and wrap up — conferences, workshops, expos, marathons and community events, run from one RegisterDesk workspace.',
      primaryCta: 'startFree', secondaryCta: 'bookDemo', screenshotId: 'dashboard-home',
    },
    overview: {
      eyebrow: 'Why one system', title: 'One workspace instead of six tools',
      paragraphs: [
        'Most events are run on a patchwork: a form builder for registrations, a payment link, a spreadsheet of attendees, a separate tool for badges and another for certificates. Every hand-off between them is a place where a name is misspelt, a payment is missed or a list goes out of date.',
        'RegisterDesk is event management software that keeps those steps in one place. The event page, the registration form, the passes and payments, the attendee list, check-in, identifiers, certificates and reports all read the same records, so what your registration desk sees on the day is exactly what attendees signed up for.',
        'It is built for organizers in India who run more than one kind of event. A conference, a marathon, a trade expo, a Rotary club evening and a college fest each get the page and the tools they need, and you can run many events side by side from the same account, with your team working in it under scoped roles.',
        'The money side is set up for India too: ticket payments are collected in rupees through Razorpay, payouts go to your bank account or UPI ID, and the platform fee on paid tickets is shown with its GST. Attendees hear from you by email, and on WhatsApp where you switch it on.',
      ],
    },
    showcase: {
      eyebrow: 'Your workspace', title: 'Every event, every stage, one dashboard',
      subtitle: 'See registrations, revenue and readiness for each event at a glance.', screenshotId: 'dashboard-home',
      highlights: [
        { iconKey: 'workspace', title: 'Multi-event management', description: 'Run many events from one account, each with its own data.' },
        { iconKey: 'security',  title: 'Role-based team access', description: 'Admins, managers, check-in staff and finance roles.' },
        { iconKey: 'reports',   title: 'Reports & exports',      description: 'Registration, attendance and financial reports.' },
      ],
    },
    capabilities: {
      eyebrow: 'Capabilities', title: 'What the platform covers',
      subtitle: 'The parts of an event, connected.',
      items: [
        { iconKey: 'domains',        title: 'Event pages',            description: 'Category templates with agenda, speakers, venue and sponsors.' },
        { iconKey: 'registration',   title: 'Registration & passes',  description: 'Custom forms, multiple passes, capacity limits.' },
        { iconKey: 'payments',       title: 'Payments',               description: 'Online payment collection through Razorpay.' },
        { iconKey: 'communications', title: 'Communication',          description: 'Email confirmations, event reminders and WhatsApp notifications.' },
        { iconKey: 'checkin',        title: 'Check-in & identifiers', description: 'QR check-in, bibs, badges and delegate IDs.' },
        { iconKey: 'certificates',   title: 'Certificates',           description: 'Design, issue in bulk and verify online.' },
      ],
    },
    workflow: {
      eyebrow: 'How it runs', title: 'From idea to final report',
      steps: [
        { title: 'Build the event',     description: 'Pick a category template, add details, passes, a registration form and your branding.' },
        { title: 'Publish',             description: 'Your event page goes live on RegisterDesk with a shareable link.' },
        { title: 'Take registrations',  description: 'Attendees register and pay; you see every registration as it arrives.' },
        { title: 'Run the day',         description: 'Assign identifiers, print badges and check people in by QR — online or offline.' },
        { title: 'Wrap up',             description: 'Issue certificates, publish results and photos, and export your reports.' },
      ],
    },
    useCases: {
      eyebrow: 'Who uses it', title: 'For the events organizers in India actually run',
      items: [
        { title: 'Conferences & seminars',  description: 'Delegate passes, agendas, speakers, sponsors and badges.' },
        { title: 'Marathons & sports',      description: 'Race categories, bibs, timing chips, results and finisher badges.' },
        { title: 'Workshops & training',    description: 'Limited seats, attendance and completion certificates.' },
        { title: 'Expos & exhibitions',     description: 'Visitor registration and QR entry for trade shows.' },
        { title: 'College & school events', description: 'Fests and symposiums run by student teams.' },
        { title: 'Community & Rotary events', description: 'Club meetings, charity runs and community programmes.' },
      ],
    },
    faqs: [
      { question: 'What is event management software?',
        answer: 'Software that runs the work around an event in one place — publishing the event, taking registrations and payments, managing attendees, checking them in and following up afterwards. RegisterDesk covers each of those stages, so you do not stitch several tools together.' },
      // RD-SEO-8E · SEO-21 — the two questions /support already asks ("Can I manage multiple events?",
      // "Can my team collaborate?") were replaced with the hub's own, more specific ones.
      { question: 'Can I give a volunteer access to only one event?',
        answer: 'Yes. Staff accounts can be limited to the events you choose; every other event in your workspace is refused to them. Team roles — admin, manager, check-in staff and finance — each have scoped permissions, and every action is recorded in an audit history.' },
      { question: 'Where do I see how each event is doing?',
        answer: 'Your dashboard shows each event’s registrations, revenue and readiness, and every event has its own workspace with registrations, check-in, communications, certificates and reports.' },
      // RD-SEO-REWORK — replaced a no-app answer repeated on /support, /event-booking-platform and
      // /qr-code-event-check-in with a hub-specific question (duplicate route copies content only).
      { question: 'Can I reuse an event’s setup for the next edition?',
        answer: 'Yes. Duplicate an event to start a new draft with all of its content already in place — registrations, revenue and attendee data are not copied — then update the dates and anything that changed.' },
      { question: 'How much does RegisterDesk cost?',
        // PRICING-RECON — no static list of paid services: which are on sale is runtime configuration.
        answer: 'Creating and publishing an event is free. Registration capacity above the free allowance is charged once per event; any optional paid services currently offered are bought per event on the License & Services step; and paid ticket sales carry a platform fee. The pricing page lists the current figures and the services on sale.', href: '/pricing' },
    ],
    related: related(LINK.registration, LINK.ticketing, LINK.booking, LINK.checkin, LINK.marathon, LINK.pricing),
    cta: CTA('Run your next event on RegisterDesk.', 'Create and publish your event free, then grow into the capacity you need.'),
  },

  // ─── /event-registration-platform ───────────────────────────────────────────
  // SEO-2 (2026-11-10) — also owns ATTENDEE MANAGEMENT: the never-deployed /event-attendee-management
  // page was merged here (it repeated this page's list, import and export). Its verified capabilities
  // carried over: the searchable list, approve / reject (single and bulk), cancel / restore,
  // identifiers, email + WhatsApp broadcasts (lib/broadcasts), certificates, team roles.
  registration: {
    slug: 'event-registration-platform', path: '/event-registration-platform',
    breadcrumbLabel: 'Event Registration Platform',
    seo: {
      title:       'Event Registration Platform & Attendee Management | RegisterDesk',
      description: 'Online event registration with custom forms, passes and capacity limits — then manage every attendee: approvals, bulk import and export, messages and certificates.',
    },
    hero: {
      eyebrow: 'Event registration platform',
      headline: 'Online event registration, built around your form',
      subheadline: 'Collect exactly the details your event needs, cap every pass, and manage every attendee from sign-up to certificate in one clean, exportable list.',
      primaryCta: 'startFree', secondaryCta: 'bookDemo', screenshotId: 'crm',
    },
    overview: {
      eyebrow: 'Registration', title: 'The registration form is where an event starts',
      paragraphs: [
        'Every event asks different questions. A workshop needs a participant’s experience level, a marathon needs a T-shirt size and an emergency contact, and a conference needs a company and a designation. RegisterDesk lets you build the registration form your event needs, field by field, instead of forcing every event into one template.',
        'Each registration is tied to a pass — free or paid, with its own capacity — so the platform stops registrations for a pass when it is full, rather than leaving you to turn people away afterwards. An event can be open to anyone or protected by an invite code, and you can require your approval before a registration is confirmed. Attendees never need an account to register.',
        'Registration is the start, not the end. Every attendee lands in one list per event that you can search by name or ticket code, filter by pass, status, payment or check-in, and export to CSV. Import a list you already have, register walk-ins at the venue, approve or reject registrations when your event requires approval — one at a time or in bulk — and cancel or restore a registration when plans change.',
        'From the same list, assign bib numbers or delegate IDs, send updates by email or WhatsApp, and issue certificates in bulk when the event is over. Your team works alongside you with role-based access, and every action is recorded in the audit history.',
      ],
    },
    showcase: {
      eyebrow: 'Attendee records', title: 'Every registration, in one list',
      subtitle: 'Search, filter, approve and export the people who signed up.', screenshotId: 'crm',
      highlights: [
        { iconKey: 'registration', title: 'Dynamic registration forms', description: 'The fields your event needs, and nothing else.' },
        { iconKey: 'lock',         title: 'Open or invite code',        description: 'Open registration, or an invite code to join.' },
        { iconKey: 'crm',          title: 'Attendee management',        description: 'One searchable list to approve, update and export.' },
      ],
    },
    capabilities: {
      eyebrow: 'Capabilities', title: 'Everything registration needs',
      subtitle: 'From the first field to the final certificate.',
      items: [
        { iconKey: 'registration',   title: 'Custom form fields',        description: 'Text, choices and the questions your event asks.' },
        { iconKey: 'invoice',        title: 'Passes & capacity limits',  description: 'Categories with their own price and capacity; registrations stop when a pass is full.' },
        { iconKey: 'reuse',          title: 'Import, walk-ins & export', description: 'Add participants in bulk or at the door. Export to CSV at any time.' },
        { iconKey: 'verify',         title: 'Approve & reject',          description: 'Review registrations when your event requires approval, singly or in bulk.' },
        { iconKey: 'broadcast',      title: 'Confirmations & messages',  description: 'Automatic email confirmations, and updates by email or WhatsApp.' },
        { iconKey: 'certificates',   title: 'Identifiers & certificates', description: 'Bib numbers or delegate IDs, and certificates issued in bulk.' },
      ],
    },
    workflow: {
      eyebrow: 'How it works', title: 'From the first registration to the last certificate',
      steps: [
        { title: 'Add passes',          description: 'Create free or paid passes, each with a capacity and an optional sales window.' },
        { title: 'Build the form',      description: 'Choose the fields you need for each attendee.' },
        { title: 'Choose who can join', description: 'Open registration or an invite code, with approval if you want to review each one.' },
        { title: 'Publish and share',   description: 'Share the event link; registrations appear in your dashboard as they arrive.' },
        { title: 'Manage attendees',    description: 'Approve, update, message and certify attendees — and export the final list.' },
      ],
    },
    useCases: {
      eyebrow: 'Use cases', title: 'Registration for every format',
      items: [
        { title: 'Workshop registration',     description: 'Limited seats, approval before confirmation, and completion certificates.' },
        { title: 'Conference registration',   description: 'Delegate details, pass types, delegate IDs and badges.' },
        { title: 'Expo visitor registration', description: 'Fast sign-up and QR entry for trade-show visitors.' },
        { title: 'Rotary & community events', description: 'Member and guest registration with free or paid passes.' },
      ],
    },
    faqs: [
      { question: 'Can I customise the registration form?',
        answer: 'Yes. Add the fields your event needs to the form, and pair it with the passes, pricing and capacity limits you set.' },
      { question: 'What happens when a pass is full?',
        answer: 'Registrations for that pass stop once its capacity is reached, and attendees see that it is full.' },
      { question: 'Can I register people who turn up at the venue?',
        answer: 'Yes. Walk-in registration lets your team add attendees on the day, and bulk import adds a list you already have.' },
      // RD-SEO-REWORK — invite-only access is /solutions/corporate's question; this page owns the window.
      { question: 'Can I set when registration opens and closes?',
        answer: 'Yes. Set an opening and closing date for registration, and give each pass its own sales window — for example, an early-bird pass that closes before general registration.' },
      { question: 'Can I approve registrations before people are confirmed?',
        answer: 'Yes. When your event requires approval, review each registration and approve or reject it, one at a time or in bulk.' },
      { question: 'How do I contact all my attendees at once?',
        answer: 'Send a message to your attendees by email or WhatsApp from the communication centre. WhatsApp messages use your event’s WhatsApp allowance.' },
      // RD-SEO-8E · SEO-21 — "Can I export…" is /support's question; this page answers the attendee side.
      { question: 'Do attendees need an account to register?',
        answer: 'No. Anyone can register as a guest with just the details your form asks for, and confirmed registrations receive an email with their QR ticket. Attendees can later sign in with a one-time code to see all their registrations in one place, but it is never required.' },
    ],
    related: related(LINK.ticketing, LINK.booking, LINK.checkin, LINK.management, LINK.conferences, LINK.pricing),
    cta: CTA('Open registrations for your next event.', 'Build your form, publish free and manage every attendee in one list.'),
  },

  // ─── /event-ticketing-platform ──────────────────────────────────────────────
  ticketing: {
    slug: 'event-ticketing-platform', path: '/event-ticketing-platform',
    breadcrumbLabel: 'Event Ticketing Platform',
    seo: {
      // RD-SEO-8E · SEO-33 — named as the page is everywhere else (URL, breadcrumb, eyebrow): "platform".
      title:       'Event Ticketing Platform – Sell Tickets Online | RegisterDesk',
      description: 'Sell event tickets online in India — paid passes, sales windows, discount coupons, Razorpay payments, QR code tickets, QR check-in and payouts to your bank or UPI.',
    },
    hero: {
      eyebrow: 'Event ticketing platform',
      headline: 'Sell event tickets online, with QR tickets and fast check-in',
      subheadline: 'Price your passes, run early-bird offers with coupons, collect payments securely and admit every ticket holder with a QR scan.',
      primaryCta: 'startFree', secondaryCta: 'bookDemo', screenshotId: 'ticket',
    },
    overview: {
      eyebrow: 'Ticketing', title: 'From the price you set to the money you receive',
      paragraphs: [
        'Selling tickets is more than a payment link. You need prices per ticket type, a window in which each one is on sale, offers for early birds and groups, a ticket the buyer can show at the door, and a clear record of what was sold and what is owed to you.',
        'On RegisterDesk each ticket type is a pass with its own price, capacity and sales window. Discount coupons handle early-bird and group pricing. Buyers pay securely through Razorpay — card details are never stored on RegisterDesk — and receive a QR code ticket they can download again at any time.',
        'At the entrance, staff scan tickets with QR check-in, which keeps working without a network. After the event, funds are released to your available balance and you can request a payout to your bank account or UPI. Paid ticket sales carry a RegisterDesk platform fee; the pricing page shows the current rate.',
      ],
    },
    showcase: {
      eyebrow: 'The ticket', title: 'A QR ticket for every buyer',
      subtitle: 'Delivered by email and downloadable whenever the buyer needs it.', screenshotId: 'ticket',
      highlights: [
        { iconKey: 'qr',       title: 'QR code tickets',             description: 'One scannable ticket per registration.' },
        { iconKey: 'payments', title: 'Secure online payments',      description: 'Collected through Razorpay checkout.' },
        { iconKey: 'checkin',  title: 'Scan at the door',            description: 'Fast QR check-in, online or offline.' },
      ],
    },
    capabilities: {
      eyebrow: 'Capabilities', title: 'Everything ticket sales need',
      subtitle: 'Pricing, payment, ticket and entry.',
      items: [
        { iconKey: 'invoice',     title: 'Ticket types & prices', description: 'Multiple passes, each with a price and capacity.' },
        { iconKey: 'fast',        title: 'Sales windows',         description: 'Open and close each pass on the dates you choose.' },
        { iconKey: 'reuse',       title: 'Discount coupons',      description: 'Early-bird, group and promotional offers.' },
        { iconKey: 'payments',    title: 'Payment tracking',      description: 'Every payment and receipt, recorded.' },
        { iconKey: 'qr',          title: 'QR tickets',            description: 'Issued on registration; self-service download.' },
        { iconKey: 'settlements', title: 'Payouts',               description: 'Request settlement to your bank account or UPI.' },
      ],
    },
    workflow: {
      eyebrow: 'How it works', title: 'From first sale to payout',
      steps: [
        { title: 'Price your passes', description: 'Set ticket types, prices, capacities and sales windows.' },
        { title: 'Add offers',        description: 'Create coupons for early birds, groups or partners.' },
        { title: 'Sell',              description: 'Buyers pay online and receive a QR ticket straight away.' },
        { title: 'Admit',             description: 'Scan tickets at the entrance with QR check-in.' },
        { title: 'Get paid',          description: 'Request a payout of your available balance to bank or UPI.' },
      ],
    },
    useCases: {
      eyebrow: 'Use cases', title: 'Ticketing for paid events',
      items: [
        { title: 'Conference passes',      description: 'Delegate, student and VIP tickets with early-bird coupons.' },
        { title: 'Workshop tickets',       description: 'Limited paid seats that close when they sell out.' },
        { title: 'Race entries',           description: 'Paid entries per distance, with bibs and timing chips.' },
      ],
    },
    faqs: [
      // RD-SEO-8E · SEO-21 — "Can I collect payments online?" is /support's question; this one is the seller's.
      { question: 'Can one event have both free and paid tickets?',
        answer: 'Yes. Each pass is free or paid on its own, so a free community pass and a paid delegate pass can sit on the same event. Paid passes go through Razorpay checkout — card details are never stored on RegisterDesk — and free passes skip the payment step.' },
      // RD-SEO-B1 — reworded: /support asks "What fees apply to paid tickets?" (content/marketing/faq.ts).
      // OWNER-APPROVED (decision A) — both fee arrangements: organizer-paid is the default; attendee-paid applies only to
      // an event set to pass fees on (pricingEngineEnabled + the event's recorded attendee_pays, lib/fees/explicitFeeModel),
      // and then checkout itemises the fee before payment (lib/fees/attendeeBreakdown).
      { question: 'What does RegisterDesk charge when I sell tickets?',
        answer: 'Each paid ticket carries the RegisterDesk platform fee. By default, the platform fee, with GST on it, is deducted from your ticket proceeds, so attendees pay the ticket price. If an event is set to pass fees to attendees, the fee is added at checkout and itemised before payment. Payment-gateway charges are separate and are charged by the payment provider, and free tickets carry no platform fee. The pricing page shows the current rate.', href: '/pricing' },
      { question: 'How do I receive the money from ticket sales?',
        answer: 'After the event collects revenue, funds are held briefly and then released to your available balance. You can then request a settlement and receive a payout to your bank account or UPI.' },
      { question: 'Can I run early-bird pricing?',
        answer: 'Yes. Use a pass with a sales window that closes on the early-bird date, or a discount coupon with the terms you set.' },
      // OWNER-APPROVED (decision B) refund wording.
      { question: 'Who handles refunds?',
        answer: 'Each organizer publishes the refund terms for their event. Refunds are processed by the RegisterDesk team: the organizer requests a refund for a registration from their dashboard, RegisterDesk reviews it, and approved refunds are paid to the original payment method. Organizers do not issue refunds themselves, and a request is not a guarantee of a refund.', href: '/refund-policy' },
    ],
    related: related(LINK.booking, LINK.checkin, LINK.registration, LINK.management, LINK.pricing),
    cta: CTA('Start selling tickets for your event.', 'Publish free; a platform fee applies only to paid tickets.'),
  },

  // ─── /event-booking-platform ────────────────────────────────────────────────
  // SEO-2 (2026-11-10) — also owns the EVENT PAGE: the never-deployed /event-hosting-platform page was
  // merged here, so one page answers "an event website people can find, share and book from".
  // Carried over from it: category templates, branding, agenda / speakers / venue / sponsors,
  // public or private listing, online & hybrid meeting links revealed after registration,
  // share-ready links.
  booking: {
    slug: 'event-booking-platform', path: '/event-booking-platform',
    breadcrumbLabel: 'Event Booking Platform',
    seo: {
      // RD-SEO-8E · SEO-33 — "platform", matching its URL, breadcrumb and eyebrow.
      title:       'Event Booking Platform & Event Pages | RegisterDesk',
      description: 'Publish an event page people can find and share, and let attendees book on their phone — choose a pass, pay securely and get a QR ticket instantly. No app needed.',
    },
    hero: {
      eyebrow: 'Event booking platform',
      headline: 'An event page people can find, share and book from',
      subheadline: 'Publish your event from a template built for its kind, share one link anywhere, and give attendees a short, mobile-first booking flow that ends with a QR ticket.',
      primaryCta: 'startFree', secondaryCta: 'bookDemo', screenshotId: 'public-event',
    },
    overview: {
      eyebrow: 'Booking', title: 'From the event page to the ticket',
      paragraphs: [
        'An event needs a home on the web: one address that explains what it is, when and where it happens, who is speaking or racing, and how to book. Building a website for every event is slow, and a social media post is not something people can register from.',
        'RegisterDesk gives every event a page of its own. Templates lay out what each kind of event needs — an agenda and speakers for a conference, distances and a race kit for a race, and a fully customisable page for any other event — and you add your banner, logo and details. Booking is built into the page, and online and hybrid events can keep their meeting link hidden until someone has registered.',
        'Most people book on their phone, often from a link someone sent them on WhatsApp. If the form is long or the payment step is confusing, they leave. On RegisterDesk attendees choose a pass, fill in only the fields you asked for and pay securely through Razorpay — no app to install — and the QR ticket arrives by email as soon as the booking is complete.',
        'Public events are listed on RegisterDesk, where people find them by search, category, city and date, and every page is set up to look right when its link is shared. Private, invite-only events stay off the listings.',
      ],
    },
    showcase: {
      eyebrow: 'The event page', title: 'A page designed for your kind of event',
      subtitle: 'Page templates for sports events, fundraisers and every other kind of event — with booking built in.', screenshotId: 'public-event',
      highlights: [
        { iconKey: 'domains',        title: 'Category templates',   description: 'A layout built for the event you are running.' },
        { iconKey: 'fast',           title: 'Short booking flow',   description: 'Only the fields you need, on any phone.' },
        { iconKey: 'communications', title: 'Instant confirmation', description: 'An email with the QR ticket, downloadable again any time.' },
      ],
    },
    capabilities: {
      eyebrow: 'Capabilities', title: 'What makes booking easy',
      subtitle: 'An event page and a booking journey, measured by completed bookings.',
      items: [
        { iconKey: 'workspace',   title: 'Branded event pages',      description: 'Your banner, logo, agenda, speakers, venue and sponsors.' },
        { iconKey: 'verify',      title: 'Event discovery',          description: 'Public events listed by category, city and date.' },
        { iconKey: 'broadcast',   title: 'Share-ready links',        description: 'Clean previews on WhatsApp and social media.' },
        { iconKey: 'payments',    title: 'Secure checkout',          description: 'Free or paid passes; payments through Razorpay, no stored card details.' },
        { iconKey: 'qr',          title: 'Instant QR tickets',       description: 'Issued as soon as the booking completes, with email reminders.' },
        { iconKey: 'lock',        title: 'Public, private or online', description: 'Listed publicly or by link only; meeting links shown after registration.' },
      ],
    },
    workflow: {
      eyebrow: 'From page to ticket', title: 'Publish once, then four steps for the attendee',
      steps: [
        { title: 'Publish the page', description: 'Choose the event type, add your details and branding, and go live.' },
        { title: 'Find the event',   description: 'Attendees arrive from a shared link, or by searching RegisterDesk.' },
        { title: 'Choose a pass',    description: 'See what each pass includes and what it costs.' },
        { title: 'Register & pay',   description: 'Fill in the form and pay securely online.' },
        { title: 'Get the ticket',   description: 'A QR ticket by email, downloadable any time.' },
      ],
    },
    useCases: {
      eyebrow: 'Use cases', title: 'Booking for public events',
      items: [
        { title: 'Conferences & summits', description: 'Agenda, speakers and delegate passes on one page.' },
        { title: 'Workshop booking',      description: 'Seats that book out — with a clear message when they do.' },
        { title: 'Community events',      description: 'Free bookings with a ticket to show at the entrance.' },
      ],
    },
    faqs: [
      { question: 'Do I need my own website to host an event?',
        answer: 'No. Every event published on RegisterDesk gets its own public page with booking built in, at a link you can share.' },
      // RD-SEO-8E · SEO-21 — "Do participants need to install an app?" is /support's; this is the sharing question.
      { question: 'Will my event link look right when shared on WhatsApp?',
        answer: 'Yes. Every event page carries its title, description and image for link previews, so a link shared on WhatsApp or social media shows a proper card, and it opens straight into the booking page in any phone browser.' },
      { question: 'What if an attendee loses their ticket?',
        answer: 'They can download it again from the event’s ticket download page at any time.' },
      { question: 'Can people find my event without the link?',
        answer: 'Public events are listed on RegisterDesk, where people search by event, category, city and date. Private events are not listed and are reachable only through their link.', href: '/events' },
      { question: 'Can I host an online or hybrid event?',
        answer: 'Yes. Add a meeting link for online and hybrid events, and choose to reveal it only to people who have registered.' },
      { question: 'Does booking work for free events too?',
        answer: 'Yes. Free passes use the same booking flow without the payment step, and attendees still receive a QR ticket.' },
    ],
    related: related(LINK.ticketing, LINK.registration, LINK.management, LINK.checkin, LINK.pricing),
    cta: CTA('Publish an event page people can book from.', 'Pick a template and go live — free to publish.'),
  },
  // ─── /qr-code-event-check-in (RD-SEO-B2) ────────────────────────────────────
  // Verified: camera scanning in the browser (components/checkin/QrScanner — ZXing), offline cache +
  // sync (lib/checkin/offlineDb, useOfflineCheckin, /api/checkin/cache + /scan), walk-ins
  // (/api/checkin/walkin), staff accounts (lib/staff, /staff/login) behind the `checkin` permission, the
  // arrivals strip (checkin/workspace/AttendanceHeader), the Find tab (name / email / phone search) and undo.
  // NOT claimed (RD-SEO-8E): session check-in — the route exists but no screen calls it.
  checkin: {
    slug: 'qr-code-event-check-in', path: '/qr-code-event-check-in',
    breadcrumbLabel: 'QR Code Event Check-in',
    seo: {
      title:       'QR Code Event Check-in Software, Works Offline | RegisterDesk',
      description: 'QR code event check-in that works offline — scan tickets with a phone camera, sync when you reconnect, find attendees by name, add walk-ins and track arrivals.',
    },
    hero: {
      eyebrow: 'QR code event check-in',
      headline: 'QR code check-in that keeps working when the network doesn’t',
      subheadline: 'Scan attendee tickets with a phone or laptop camera, keep admitting people offline, register walk-ins at the door and see how many have arrived — with no app to install.',
      primaryCta: 'startFree', secondaryCta: 'bookDemo', screenshotId: 'checkin',
    },
    overview: {
      eyebrow: 'Check-in', title: 'The entrance is where an event is judged',
      paragraphs: [
        'However smooth registration was, attendees remember the queue at the door. Paper lists and spreadsheets slow it down, and a venue with weak mobile signal can stop an online-only check-in tool altogether. RegisterDesk check-in is built for the entrance: every registration carries a QR ticket, and your team admits people by scanning it.',
        'Check-in runs in the browser, so volunteers use the phone or laptop they already have. The camera scans the attendee’s QR ticket and the result shows straight away. If the connection drops, scanning carries on from a copy of the attendee list held on the device, and the check-ins sync automatically when the network returns.',
        'Give each volunteer their own staff account with check-in access, so the gate team never needs your organizer login or sees your finances. Find an attendee by name, email or phone when they arrive without their ticket, register walk-ins at the door, undo a mistaken scan, and keep an eye on arrivals — the check-in screen shows how many people have arrived against how many are expected.',
      ],
    },
    showcase: {
      eyebrow: 'At the door', title: 'Scan, admit, next',
      subtitle: 'A check-in screen designed for a queue, not a desk.', screenshotId: 'checkin',
      highlights: [
        { iconKey: 'qr',       title: 'Camera scanning',  description: 'Scan QR tickets with any phone or laptop camera.' },
        { iconKey: 'fast',     title: 'Works offline',    description: 'Keep scanning without a network; sync later.' },
        { iconKey: 'security', title: 'Staff accounts',   description: 'Check-in access without your organizer login.' },
      ],
    },
    capabilities: {
      eyebrow: 'Capabilities', title: 'Everything the entrance needs',
      subtitle: 'From the first scan to the last arrival.',
      items: [
        { iconKey: 'qr',           title: 'QR ticket scanning',   description: 'Every registration carries a scannable ticket.' },
        { iconKey: 'fast',         title: 'Offline check-in',     description: 'Scanning continues offline and syncs automatically.' },
        { iconKey: 'registration', title: 'Walk-in registration', description: 'Register and admit people who arrive without a ticket.' },
        { iconKey: 'verify',       title: 'Find without a ticket', description: 'Look attendees up by name, email or phone at the door.' },
        { iconKey: 'identifier',   title: 'Badges & identifiers', description: 'Bib numbers, delegate IDs and printed badges.' },
        { iconKey: 'reports',      title: 'Arrival tracking',     description: 'See how many have arrived against how many are expected.' },
      ],
    },
    workflow: {
      eyebrow: 'How it works', title: 'Set up check-in before the doors open',
      steps: [
        { title: 'Invite your gate team', description: 'Create staff accounts with check-in access for each volunteer.' },
        { title: 'Prepare the devices',   description: 'Open check-in on each phone or laptop while online, so the attendee list is ready offline.' },
        { title: 'Scan at the door',      description: 'Scan each QR ticket; the result shows immediately, online or offline.' },
        { title: 'Handle the exceptions', description: 'Register walk-ins on the spot and find attendees who forgot their ticket.' },
        { title: 'Watch arrivals',        description: 'Follow the arrivals count against the number expected, on every device.' },
      ],
    },
    useCases: {
      eyebrow: 'Use cases', title: 'Check-in for every kind of entrance',
      items: [
        { title: 'Race kit collection & start lines', description: 'Scan runners at the kit counter and the start, even outdoors without signal.' },
        { title: 'Conference & expo entry',           description: 'Admit delegates and visitors at the entrance with badges and QR tickets.' },
        { title: 'Rotary & community events',         description: 'Quick entry for members and guests, with walk-ins at the door.' },
      ],
    },
    faqs: [
      { question: 'Do I need a separate scanner device or app for check-in?',
        answer: 'No. Check-in runs in the browser and uses the camera of the phone or laptop your team already has. There is nothing to install.' },
      { question: 'What happens to check-ins made without a network?',
        answer: 'They are recorded on the device and sync automatically when the connection returns. Open check-in while online before the event, so the attendee list is available offline.' },
      { question: 'Can volunteers check people in without my organizer login?',
        answer: 'Yes. Create staff accounts with check-in access. Volunteers sign in with their own account and see only what check-in needs.' },
      { question: 'What if someone arrives without registering?',
        answer: 'Register them as a walk-in at the door. They are added to your attendee list like any other registration.' },
      { question: 'Can I see how many people have arrived?',
        answer: 'Yes. The check-in screen shows how many people have checked in against how many are expected.' },
      { question: 'What if an attendee has lost their QR ticket?',
        answer: 'Search for them by name, email or phone on the check-in screen and admit them from the result. They can also download their ticket again from the event’s ticket page.' },
    ],
    related: related(LINK.registration, LINK.ticketing, LINK.marathon, LINK.conferences, LINK.pricing),
    cta: CTA('Make your entrance the fastest part of the event.', 'Set up check-in for free with your next event.'),
  },

  // ─── /marathon-registration (RD-SEO-B2) ─────────────────────────────────────
  // RACES only — /solutions/sports is the broad sports-events page (B1). Verified: distances as
  // passes, the identifier engine (bib ranges, reserve / swap / block), timing tags
  // (lib/identifiers/timingTags), the KIT_COLLECTION attendee message (lib/notifications/catalog),
  // race results + finisher badges (features/race-operations, features/finisher-badges), runner
  // photos (features/runner-photos — photos are a paid per-event service), certificates.
  marathon: {
    slug: 'marathon-registration', path: '/marathon-registration',
    breadcrumbLabel: 'Marathon Registration',
    seo: {
      title:       'Marathon & Running Race Registration Software | RegisterDesk',
      description: 'Marathon registration software for running races — entries by distance, bib numbers, timing-chip mapping, kit collection, results, finisher badges and race photos.',
    },
    hero: {
      eyebrow: 'Marathon registration',
      headline: 'Marathon registration, bibs, timing and results in one place',
      subheadline: 'Take race entries by distance, assign bib numbers, map timing chips, run kit collection, and publish results with finisher badges and certificates — for marathons, half marathons, 10Ks and fun runs.',
      primaryCta: 'startFree', secondaryCta: 'bookDemo', screenshotId: 'identifier-center',
    },
    overview: {
      eyebrow: 'Race registration', title: 'A race is a chain — registration is only the first link',
      paragraphs: [
        'A running race asks more of its registration than most events. Every runner needs the right distance, a bib number that matches their timing chip, their kit collected before race day and a result at the finish. When registration, bibs and results live in separate tools, every hand-off is a chance for a runner to end up with the wrong bib or no result.',
        'RegisterDesk keeps the chain connected. Each distance — full marathon, half marathon, 10K, 5K or a fun run — is a pass with its own price, capacity and sales window, and the registration form collects what you need, from date of birth to T-shirt size and emergency contact. Bib numbers come from the identifier engine in the ranges you set for each distance, and timing chips are mapped to bibs.',
        'Send runners their kit-collection details and scan them at the kit counter and the start line with the same QR check-in, which works offline. After the finish, publish official results by distance, let finishers download a finisher badge built from their result and a certificate, and let runners find their race photos.',
      ],
    },
    showcase: {
      eyebrow: 'Race day ready', title: 'From entry to finish line',
      subtitle: 'Bibs, chips and results tied to the same runner record.', screenshotId: 'identifier-center',
      highlights: [
        { iconKey: 'identifier', title: 'Bib management',     description: 'Bib ranges per distance, with reserve, swap and block.' },
        { iconKey: 'sports',     title: 'Timing-chip mapping', description: 'Map timing chips to bibs before race day.' },
        { iconKey: 'reports',    title: 'Official results',   description: 'Publish results by distance for every finisher.' },
      ],
    },
    capabilities: {
      eyebrow: 'Capabilities', title: 'Everything a race needs',
      subtitle: 'Built around the runner, from entry to finish.',
      items: [
        { iconKey: 'registration', title: 'Entries by distance',  description: 'A pass per distance with its own price and capacity.' },
        { iconKey: 'identifier',   title: 'Bib numbers',          description: 'Number ranges per distance from the identifier engine.' },
        { iconKey: 'sports',       title: 'Timing chips',         description: 'Map chips to bibs for timed results.' },
        { iconKey: 'checkin',      title: 'Kit collection',       description: 'Kit-collection details for runners, and QR check-in at the counter.' },
        { iconKey: 'reports',      title: 'Results & badges',     description: 'Official results and a finisher badge from each result.' },
        { iconKey: 'certificates', title: 'Certificates & photos', description: 'Finisher certificates, and race photos runners can find.' },
      ],
    },
    workflow: {
      eyebrow: 'How it runs', title: 'Race registration, start to finish',
      steps: [
        { title: 'Set up distances',  description: 'Create a pass for each distance, with price, capacity and a sales window for early-bird entries.' },
        { title: 'Open entries',      description: 'Runners register and pay online and receive a QR ticket by email.' },
        { title: 'Assign bibs',       description: 'Allocate bib ranges per distance; reserve numbers for elites or sponsors.' },
        { title: 'Map timing chips',  description: 'Map each timing chip to its bib so results match the right runner.' },
        { title: 'Kit and start',     description: 'Send kit-collection details and scan runners at the counter and the start.' },
        { title: 'Results and more',  description: 'Publish results, then finisher badges, certificates and race photos.' },
      ],
    },
    useCases: {
      eyebrow: 'Use cases', title: 'For every running race',
      items: [
        { title: 'City marathons',        description: 'Full and half marathons with multiple distances and bib ranges.' },
        { title: '10K, 5K & fun runs',    description: 'Shorter distances with simple entries and kit collection.' },
        { title: 'Charity runs',          description: 'Races with bibs, timing and results for a cause.' },
      ],
    },
    faqs: [
      { question: 'Can I offer several race distances in one event?',
        answer: 'Yes. Each distance is a pass with its own price, capacity and sales window, so a marathon, half marathon and 10K can share one event page and one registration form.' },
      { question: 'Can I reserve bib numbers for elite runners or sponsors?',
        answer: 'Yes. Set bib ranges per distance, then reserve, swap or block individual numbers. Bibs can be assigned before kit collection.' },
      { question: 'How do timing chips connect to results?',
        answer: 'Map each timing chip to its runner’s bib. Published results are then matched to the right runner, by distance.' },
      { question: 'How do runners collect their race kit?',
        answer: 'Send runners their kit-collection details — where and when — and scan their QR ticket at the kit counter with the same check-in used at the start, which works offline.' },
      { question: 'Can runners get a finisher badge and find their photos?',
        answer: 'Yes. Finishers can download a finisher badge built from their official result and a certificate. Race photos are an optional per-event service where it is offered; runners can find their own photos once they are published.', href: '/results' },
    ],
    related: related(LINK.sports, LINK.checkin, LINK.results, LINK.ticketing, LINK.pricing),
    cta: CTA('Open entries for your next race.', 'Start free and set up your distances in minutes.'),
  },
} satisfies Record<string, SolutionPageConfig>

/** The landing pages, in the order every surface lists them. */
export const COMMERCIAL_PAGE_LIST: SolutionPageConfig[] = [
  COMMERCIAL_PAGES.management,
  COMMERCIAL_PAGES.registration,
  COMMERCIAL_PAGES.ticketing,
  COMMERCIAL_PAGES.booking,
  COMMERCIAL_PAGES.checkin,
  COMMERCIAL_PAGES.marathon,
]
