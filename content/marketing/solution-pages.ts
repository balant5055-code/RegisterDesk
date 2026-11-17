// Phase P.3 — /solutions/* page content (CONFIG ONLY).
//
// Vertical solution pages, built from REAL platform capabilities (grounded in the
// SOLUTIONS registry). Reuses the platform framework's section item types. No
// fake data, no placeholder copy.

import type {
  PlatformHeroConfig, PlatformCtaConfig,
  PlatformCapabilityItem, PlatformHighlightItem, PlatformUseCaseItem,
} from '@/lib/marketing/platform/types'

interface SectionHeader { eyebrow?: string; title: string; subtitle?: string }

// RD-SEO-F — a question this page answers, rendered visibly AND as FAQPage markup.
export interface SolutionFaq { question: string; answer: string; href?: string }

// RD-SEO-F — an internal link to a related page, with the reason to follow it.
export interface SolutionLink { label: string; href: string; description: string }

export interface SolutionPageConfig {
  slug:            string
  // The page's own path. Optional: a /solutions/* page omits it and resolves to
  // `/solutions/{slug}`; the commercial landing pages (content/marketing/commercial-pages)
  // live at the root and name theirs.
  path?:           string
  breadcrumbLabel: string
  seo:             { title: string; description: string }
  hero:            PlatformHeroConfig
  // RD-SEO-F — real prose about who the page is for and how the platform serves them. The
  // tile sections below say WHAT exists; this says why it matters, in sentences a reader (and
  // a search engine) can use. Optional so a page without it renders exactly as before.
  overview?:       SectionHeader & { paragraphs: string[] }
  showcase:        SectionHeader & { screenshotId: string; highlights?: PlatformHighlightItem[] }
  capabilities:    SectionHeader & { items: PlatformCapabilityItem[] }
  // RD-SEO-F — how the work actually runs, step by step.
  workflow?:       SectionHeader & { steps: PlatformUseCaseItem[] }
  useCases:        SectionHeader & { items: PlatformUseCaseItem[] }
  faqs?:           SolutionFaq[]
  // RD-SEO-F — where to go next on this site; every href must be a real page.
  related?:        SectionHeader & { links: SolutionLink[] }
  cta:             PlatformCtaConfig
}

// The path a solution page is served at.
export function solutionPath(config: Pick<SolutionPageConfig, 'slug' | 'path'>): string {
  return config.path ?? `/solutions/${config.slug}`
}

const STD_CTA = (headline: string, subheadline: string): PlatformCtaConfig => ({
  headline, subheadline, primaryCta: 'startFree', secondaryCta: 'bookDemo',
})

export const SOLUTION_PAGES: Record<string, SolutionPageConfig> = {
  // RD-SEO-B1 — repositioned from marathon registration to sports event management across
  // disciplines; a dedicated marathon page is planned separately (Phase 2 B2) and must not
  // compete with this one. Disciplines are the sports subtypes the wizard offers
  // (components/wizard/passSubtypeConfig.ts); results and finisher badges are race features.
  sports: {
    slug: 'sports', breadcrumbLabel: 'Sports Events',
    seo: {
      title:       'Sports Event Management & Registration Software | RegisterDesk',
      description: 'Manage sports events and tournaments online — athlete and team registration by category, entry fees, athlete numbers, waivers, offline QR check-in and certificates.',
    },
    hero: {
      eyebrow: 'Sports events', headline: 'Sports event management, from entries to results',
      subheadline: 'Take athlete and team entries by category, collect entry fees, assign athlete numbers, record participation waivers and check participants in even offline — for tournaments, meets, races and multi-sport events.',
      primaryCta: 'startFree', secondaryCta: 'bookDemo', screenshotId: 'identifier-center',
    },
    overview: {
      eyebrow: 'Sports event management', title: 'One system for tournaments, races and multi-sport events',
      paragraphs: [
        'Sports events come in many shapes — a cricket or football tournament, a badminton open, a swimming meet, a cycling race or a triathlon. Each needs the same groundwork: entries by category, entry fees, participant details, a way to identify every athlete, and a smooth check-in on the day. RegisterDesk gives every sports event that groundwork in one workspace.',
        'Create the event as a sports event and choose its discipline — running, cycling, swimming, triathlon, or a tournament such as cricket, football, hockey, tennis, badminton, basketball or volleyball. Each category, age group or division is a pass with its own price and capacity, and the registration form collects what you need, from date of birth to club or T-shirt size.',
        'Tournaments can take entries from individuals, from teams or both — a team registers together under one team name, with its captain and the size limits you set. Assign athlete or bib numbers from the identifier engine, check participants in by QR code even without a network, and export every entry whenever you need it.',
        'Running, cycling and triathlon races add timed results: timing chips mapped to bibs, official results by race and finisher badges. That race workflow is described on the marathon registration page.',
      ],
    },
    showcase: {
      eyebrow: 'Built for sport', title: 'From entries to the finish line',
      subtitle: 'Registration, identifiers and check-in, connected for every discipline.', screenshotId: 'checkin',
      highlights: [
        { iconKey: 'workspace',  title: 'Categories & divisions', description: 'Each category is a pass with its own price and capacity.' },
        { iconKey: 'identifier', title: 'Athlete numbers',         description: 'Assign bib or athlete numbers per category.' },
        { iconKey: 'checkin',    title: 'Offline gate check-in',   description: 'Admit participants fast, even without a network.' },
      ],
    },
    capabilities: {
      eyebrow: 'Capabilities', title: 'Everything a sports event needs',
      subtitle: 'Real platform capabilities, set up for sport.',
      items: [
        { iconKey: 'registration', title: 'Athlete registration',  description: 'Entries by category, with custom form fields.' },
        { iconKey: 'payments',     title: 'Entry fees',            description: 'Collect entry fees online through secure checkout.' },
        { iconKey: 'identifier',   title: 'Athlete & bib numbers', description: 'Number ranges per category, with reserve and swap.' },
        { iconKey: 'checkin',      title: 'Offline check-in',      description: 'QR check-in at the gate that works without a network.' },
        { iconKey: 'reports',      title: 'Race results',          description: 'Publish official results for running and endurance races.' },
        { iconKey: 'certificates', title: 'Certificates & badges', description: 'Participation certificates, and finisher badges for races.' },
      ],
    },
    workflow: {
      eyebrow: 'How it runs', title: 'From first entry to final whistle',
      steps: [
        { title: 'Choose the discipline', description: 'Set up a sports event for a race, a tournament or a multi-sport event.' },
        { title: 'Set up categories',     description: 'Create a pass for each category, age group or division, with its own price, capacity and sales window.' },
        { title: 'Open registration',     description: 'Athletes register and pay their entry fee; every entry lands in one list.' },
        { title: 'Assign numbers',        description: 'Allocate bib or athlete numbers per category from the identifier engine.' },
        { title: 'Run the day',           description: 'Check participants in by QR code at the gate — online or offline.' },
        { title: 'Close it out',          description: 'Publish results for races and issue certificates to participants.' },
      ],
    },
    useCases: {
      eyebrow: 'Use cases', title: 'For every discipline',
      items: [
        { title: 'Tournaments',              description: 'Cricket, football, badminton and other tournaments with entries by category.' },
        { title: 'Endurance races',          description: 'Running, cycling and triathlon events with bibs, timing chips and results.' },
        { title: 'Swimming & multi-sport',   description: 'Meets and multi-sport events with age groups and divisions.' },
        { title: 'Sports & fitness events',  description: 'Community sports days and fitness events with simple registration.' },
      ],
    },
    faqs: [
      { question: 'Which sports can I run on RegisterDesk?',
        answer: 'Running, cycling and swimming events, triathlons, and tournaments for cricket, football, hockey, tennis, badminton, basketball and volleyball, as well as general sports and fitness events. Each is created as a sports event with its discipline chosen in the setup.' },
      { question: 'Can I set up categories, age groups or divisions?',
        answer: 'Yes. Each category, age group or division is a pass with its own price, capacity and sales window, and athletes choose one when they register. Extra details are collected with custom form fields.' },
      { question: 'Can I assign athlete or bib numbers?',
        answer: 'Yes. The identifier engine assigns numbers per category in the ranges you define, and lets you reserve, swap or block numbers. Numbering is optional, so an event without numbers can still publish.' },
      // RD-SEO-REWORK — offline check-in is /qr-code-event-check-in's question; this one is sport-specific
      // (RD-WAIVER-01: optional, organizer wording, must be accepted, recorded server-side).
      { question: 'Can athletes accept a participation waiver when they register?',
        answer: 'Yes. Switch on the participation waiver for a sports event and write your own wording. Each athlete must tick to accept it before registering, and the acceptance is recorded with the wording they accepted.' },
      // RD-SEO-8E · SEO-21 — race results are /marathon-registration's question; this page asks the tournament one.
      { question: 'Can teams register for a tournament?',
        answer: 'Yes. Set registration to individual, team or both. A team registers together under one team name, with a captain if you require one and between the minimum and maximum team size you set, and each member’s details are collected.' },
    ],
    related: {
      eyebrow: 'Keep exploring', title: 'Related pages',
      links: [
        { label: 'Event registration platform', href: '/event-registration-platform', description: 'Registration forms, passes and capacity for every kind of event.' },
        { label: 'Event ticketing platform',    href: '/event-ticketing-platform',    description: 'Collect entry fees online with QR tickets and payouts.' },
        // RD-SEO-B2 — running races have their own page; this one stays the broad sports-events page.
        { label: 'Marathon registration',       href: '/marathon-registration',       description: 'Running races: entries by distance, bibs, timing chips and results.' },
        { label: 'Published race results',      href: '/results',                     description: 'See how official results look to athletes and spectators.' },
        { label: 'Pricing',                     href: '/pricing',                     description: 'Free to create and publish; see how registration capacity is charged.' },
      ],
    },
    cta: STD_CTA('Run your next sports event on RegisterDesk.', 'Start free and set up your event in minutes.'),
  },

  // RD-SEO-8E · SEO-09 (2026-11-17) — re-verified against the code; four claims removed:
  //   • speaker / sponsor APPLICATIONS — the public forms and review tabs exist, but no organizer screen can
  //     switch them on (eventDetails.applications.*.enabled defaults false and nothing writes it);
  //   • delegates PICKING sessions — the public registration form sends no session selection; only the API
  //     accepts one, so per-session capacity is never exercised by an attendee;
  //   • SESSION check-in — /api/checkin/session has no caller in any screen;
  //   • the agenda's TRACK FILTER — only the dedicated conference template has it, and that event type is a
  //     Super Admin release switch (off by default, lib/events/eventTypeAvailability). Conferences run as
  //     custom events today, whose page lists each session's track, hall and speakers.
  // What stays is shipped for every event type: the agenda built in the event editor (eventDetails.schedule
  // .agenda — date, times, type, track, location, speakers, breaks; rendered by the public page), speakers and
  // sponsors on the page, passes and coupons, badges, QR entry check-in and verifiable certificates.
  conferences: {
    slug: 'conferences', breadcrumbLabel: 'Conferences',
    seo: {
      title:       'Conference Registration Software | RegisterDesk',
      description: 'Conference registration software: delegate passes and coupons, a multi-track agenda with speakers, sponsors on the page, delegate badges, QR check-in and certificates.',
    },
    hero: {
      eyebrow: 'Conferences', headline: 'Conference registration and delegate management',
      subheadline: 'Sell delegate passes, publish your agenda and speakers, print delegate badges, check delegates in by QR code and issue attendance certificates — all connected to registration and payments.',
      primaryCta: 'startFree', secondaryCta: 'bookDemo', screenshotId: 'sessions',
    },
    overview: {
      eyebrow: 'Conference registration', title: 'Delegate registration and the agenda, together',
      paragraphs: [
        'A conference sells several kinds of pass — delegate, student, early bird, VIP — and every delegate needs a badge, the programme for the day and often a certificate of attendance. RegisterDesk keeps registration and the programme in one workspace, so you are never reconciling a spreadsheet of delegates against a separate agenda.',
        'Publish a conference page with your agenda, speakers and sponsors, sell passes with discount coupons for early birds or groups, and collect the delegate details you need with a custom registration form — company, designation, dietary needs or anything else. The agenda lists your programme by day — each session with its time, track, room and speakers, and breaks marked as breaks.',
        'On the day, print delegate badges, check delegates in at the entrance by QR code — even if the venue’s network drops — and register walk-ins at the desk. Afterwards, issue attendance certificates in bulk; every certificate carries a link that anyone can use to verify it.',
      ],
    },
    showcase: {
      eyebrow: 'Built for delegates', title: 'Sessions, speakers, and delegates in one place',
      subtitle: 'Plan the agenda and run the day from one workspace.', screenshotId: 'sessions',
      highlights: [
        { iconKey: 'sessions',   title: 'Multi-track agendas', description: 'Sessions by day, with tracks, rooms and speakers.' },
        { iconKey: 'identifier', title: 'Delegate badges',     description: 'Delegate IDs and print-ready badges.' },
        { iconKey: 'checkin',    title: 'QR entry check-in',   description: 'Admit delegates fast, even offline.' },
      ],
    },
    capabilities: {
      eyebrow: 'Capabilities', title: 'Everything a conference needs',
      subtitle: 'Run the agenda and the audience together.',
      items: [
        { iconKey: 'registration', title: 'Registration & passes', description: 'Delegate, student and VIP passes, with coupons.' },
        { iconKey: 'sessions',     title: 'Sessions & agenda',     description: 'A multi-track, multi-day programme on the event page.' },
        { iconKey: 'crm',          title: 'Speakers & sponsors',   description: 'Speaker profiles and sponsor logos on the event page.' },
        { iconKey: 'identifier',   title: 'Delegate identifiers',  description: 'Assign delegate IDs and print badges in bulk.' },
        { iconKey: 'checkin',      title: 'Entry check-in',        description: 'Scan delegate tickets at the entrance, online or offline.' },
        { iconKey: 'certificates', title: 'Certificates',          description: 'Issue attendance certificates in bulk.' },
      ],
    },
    // RD-SEO-8E — verified in components/wizard/eventDetailsConfig (AgendaSession) and the custom template's
    // programme block (components/event-templates/custom/CustomSections — by day, with type, track, location, speakers).
    workflow: {
      eyebrow: 'How it runs', title: 'From programme to certificate',
      steps: [
        { title: 'Build the programme',        description: 'Add sessions and breaks by day, each with its time, track, room and speakers.' },
        { title: 'Publish the conference page', description: 'Your agenda, speakers, venue and sponsors on one page delegates can share.' },
        { title: 'Open delegate registration', description: 'Sell delegate, student and VIP passes, with coupons for early birds and groups.' },
        { title: 'Badge and admit',            description: 'Print delegate badges in bulk and check delegates in at the entrance by QR code.' },
        { title: 'Certify',                    description: 'Issue attendance certificates in bulk, each with a verification link.' },
      ],
    },
    useCases: {
      eyebrow: 'Use cases', title: 'For every kind of conference',
      items: [
        { title: 'Tech & business',  description: 'Multi-track conferences with speakers and sponsors.' },
        { title: 'Academic',         description: 'Paper sessions, tracks, and delegate management.' },
        { title: 'Summits & forums', description: 'Curated events with invite codes and controlled capacity.' },
        { title: 'Seminars & CMEs',  description: 'Single-day professional programmes with attendance certificates.' },
      ],
    },
    faqs: [
      { question: 'Can I offer different pass types for one conference?',
        answer: 'Yes. Create as many passes as you need — delegate, student, VIP or day passes — each with its own price, capacity and sales window, and use discount coupons for early-bird or group pricing.' },
      { question: 'Can I show speakers and sponsors on the conference page?',
        answer: 'Yes. Add speaker profiles and sponsor logos in the event editor, and they appear on the public event page alongside the agenda.' },
      { question: 'Can I print delegate badges?',
        answer: 'Yes. Design badges and ID cards in the badge designer and generate them in bulk as print-ready PDFs.' },
      { question: 'Can I organise the agenda into tracks and rooms?',
        answer: 'Yes. Give each session its time, track, room and speakers in the event editor; the public page lists the programme in order with each session’s track, room and speakers, and marks breaks.' },
      { question: 'Can I run a multi-day conference?',
        answer: 'Yes. Agenda sessions carry their own date, so a multi-day programme is shown day by day on the event page, and day passes can sit alongside full-conference passes.' },
      { question: 'Can delegates verify their attendance certificate?',
        answer: 'Yes. Each certificate has a verification link, so an employer or institution can confirm it was issued by your event.' },
    ],
    related: {
      eyebrow: 'Keep exploring', title: 'Related pages',
      links: [
        { label: 'Event ticketing platform', href: '/event-ticketing-platform', description: 'Sell delegate passes online with coupons and QR tickets.' },
        { label: 'Event registration platform', href: '/event-registration-platform', description: 'Custom delegate forms, capacity limits and confirmations.' },
        { label: 'QR code event check-in', href: '/qr-code-event-check-in', description: 'Scan delegates in at the entrance, even offline.' },
        { label: 'Corporate events', href: '/solutions/corporate', description: 'Private, invite-code events for company audiences.' },
      ],
    },
    cta: STD_CTA('Run your next conference on RegisterDesk.', 'Start free and build your agenda today.'),
  },

  schools: {
    slug: 'schools', breadcrumbLabel: 'Schools & Colleges',
    seo: {
      title:       'College Event & Fest Registration Platform | RegisterDesk',
      description: 'Run college fests, symposiums, workshops and campus events — student registration, free or paid passes, QR check-in and participation certificates.',
    },
    hero: {
      eyebrow: 'Schools & Colleges', headline: 'College fest and campus event registration',
      subheadline: 'Register students, manage passes, check participants in, and issue participation certificates — from one simple platform.',
      primaryCta: 'startFree', secondaryCta: 'bookDemo', screenshotId: 'certificates',
    },
    overview: {
      eyebrow: 'Campus events', title: 'Campus events a student team can run',
      paragraphs: [
        'College fests, technical symposiums, workshops and sports days are often run by student volunteers on a tight timeline. RegisterDesk gives the organizing team one place to open registrations, issue passes, check participants in and send certificates — without building a website or managing spreadsheets.',
        'Publish an event page students can share, collect the details your college needs — department, year, roll number — and offer free or paid passes for each event or day. Volunteers get role-based access, so the people on the gate can check participants in without seeing the finances.',
        'When the event ends, issue participation certificates in bulk, each with a verification link, and export the participant list for your records. Next year’s fest starts from the same workspace, with last year’s event still there to refer back to.',
      ],
    },
    showcase: {
      eyebrow: 'Built for campus', title: 'Run campus events from sign-up to certificate',
      subtitle: 'Everything a fest or campus event needs.', screenshotId: 'certificates',
      highlights: [
        { iconKey: 'registration', title: 'Student registration',     description: 'Simple sign-up for students and guests.' },
        { iconKey: 'invoice',      title: 'Pass management',          description: 'Day passes and event passes per fest.' },
        { iconKey: 'certificates', title: 'Participation certificates', description: 'Issue certificates to participants in bulk.' },
      ],
    },
    capabilities: {
      eyebrow: 'Capabilities', title: 'Everything a campus event needs',
      subtitle: 'Simple to run, even for a student team.',
      items: [
        { iconKey: 'registration', title: 'Student registration',     description: 'Collect registrations with custom fields.' },
        { iconKey: 'invoice',      title: 'Pass management',          description: 'Sell or issue passes per event or day.' },
        { iconKey: 'checkin',      title: 'Check-in',                 description: 'Fast QR check-in at the gate.' },
        { iconKey: 'certificates', title: 'Participation certificates', description: 'Generate and deliver certificates.' },
        { iconKey: 'crm',          title: 'Participant CRM',          description: 'Keep a record of every participant.' },
      ],
    },
    // RD-SEO-8E · SEO-21 — the audit found this page thin; it now walks through how a student team runs a fest.
    workflow: {
      eyebrow: 'How it runs', title: 'From announcement to certificates',
      steps: [
        { title: 'Set up each event',     description: 'Create the fest, each competition or each workshop, with a page students can share.' },
        { title: 'Add passes',            description: 'Free or paid passes per event or per day, each with its own capacity.' },
        { title: 'Collect student details', description: 'Department, year, roll number and anything else your college needs.' },
        { title: 'Run the gate',          description: 'Volunteers check participants in by QR code using their own staff accounts.' },
        { title: 'Certify',               description: 'Issue participation certificates in bulk, each with a verification link.' },
      ],
    },
    useCases: {
      eyebrow: 'Use cases', title: 'For every campus event',
      items: [
        { title: 'College fests',          description: 'Cultural and technical fests with passes and check-in.' },
        { title: 'Hackathons & competitions', description: 'Team entries with a team name, a captain and size limits.' },
        { title: 'Workshops & seminars',   description: 'Sign-ups, attendance, and completion certificates.' },
        { title: 'Sports days',            description: 'Inter-house and inter-college events with identifiers.' },
      ],
    },
    faqs: [
      { question: 'Can students register for free?',
        answer: 'Yes. Passes can be free or paid, and one event can offer both. Creating and publishing an event is free; the pricing page explains how registration capacity is charged.', href: '/pricing' },
      // RD-SEO-REWORK — volunteer check-in is /qr-code-event-check-in's question; certificates are the campus one.
      { question: 'Where do students find their certificates?',
        answer: 'In their RegisterDesk account and on the event’s certificate page. Every certificate carries a verification link that a college or employer can use to confirm it.' },
      { question: 'Can I collect department and year details?',
        answer: 'Yes. Add custom fields to the registration form and export the responses to CSV.' },
      { question: 'Can students enter a competition as a team?',
        answer: 'Yes. Set the event’s registration to team or both, and a team registers together under one team name, with a captain if you require one and the team size limits you set.' },
      { question: 'Can I run several fest events at once?',
        answer: 'Yes. Manage many events from one workspace, each with its own registrations, passes and participants.' },
    ],
    related: {
      eyebrow: 'Keep exploring', title: 'Related pages',
      links: [
        { label: 'Event registration platform', href: '/event-registration-platform', description: 'Custom forms, passes and capacity limits for any event.' },
        { label: 'Event booking platform', href: '/event-booking-platform', description: 'Publish a shareable event page students can book from in minutes.' },
        { label: 'Conferences', href: '/solutions/conferences', description: 'Agendas, speakers and delegate badges for symposiums.' },
      ],
    },
    cta: STD_CTA('Run your next campus event on RegisterDesk.', 'Start free — no setup cost.'),
  },

  corporate: {
    slug: 'corporate', breadcrumbLabel: 'Corporate Events',
    seo: {
      title:       'Corporate Event Registration & Management | RegisterDesk',
      description: 'Corporate event registration with private, invite-code access, approval before confirmation, role-based team access, delegate badges, QR check-in and attendance reports.',
    },
    hero: {
      eyebrow: 'Corporate Events', headline: 'Corporate event registration with controlled access',
      subheadline: 'Run invite-only corporate events with role-based team access, identifiers and check-in, and the reports your stakeholders need.',
      primaryCta: 'startFree', secondaryCta: 'bookDemo', screenshotId: 'event-home',
    },
    overview: {
      eyebrow: 'Corporate events', title: 'Private events with a guest list you control',
      paragraphs: [
        'Town halls, offsites, product launches and partner events usually have a known audience. RegisterDesk lets you keep a corporate event private — left out of public listings and search engines, reachable only by its link — and protect registration with an invite code you share with the people you invite. You can also require your approval before any registration is confirmed.',
        'Your team works in one workspace with role-based access: admins, managers, check-in staff and finance each see what their role needs. Collect the details your company requires on the registration form, and send confirmations and reminders by email, and on WhatsApp where you enable it.',
        'At the venue, print badges, admit guests with QR check-in and see who has arrived. Afterwards, export attendance and registration reports for your stakeholders. Every action your team takes is recorded in an audit history, so you can always see who changed what.',
      ],
    },
    showcase: {
      eyebrow: 'Built for teams', title: 'Run private, invite-only corporate events',
      subtitle: 'Control who attends and who manages.', screenshotId: 'event-home',
      highlights: [
        { iconKey: 'lock',       title: 'Private events',       description: 'Invite-only events with controlled access.' },
        { iconKey: 'security',   title: 'Role-based team access', description: 'Scope what each team member can do.' },
        { iconKey: 'identifier', title: 'Identifiers & check-in', description: 'Badges and fast on-site check-in.' },
      ],
    },
    capabilities: {
      eyebrow: 'Capabilities', title: 'Everything a corporate event needs',
      subtitle: 'Controlled, reportable, and connected.',
      items: [
        { iconKey: 'lock',       title: 'Private / invite code', description: 'Unlisted events with an invite code to register.' },
        { iconKey: 'security',   title: 'Role-based team access', description: 'Admin, manager, check-in, and finance roles.' },
        { iconKey: 'identifier', title: 'Identifiers & badges',  description: 'Assign delegate IDs and badges.' },
        { iconKey: 'checkin',    title: 'On-site check-in',      description: 'Fast QR check-in at the venue.' },
        { iconKey: 'reports',    title: 'Reports & exports',     description: 'Attendance and registration reporting.' },
      ],
    },
    // RD-SEO-8E · SEO-21 — the audit found this page thin; it now walks through a private company event.
    workflow: {
      eyebrow: 'How it runs', title: 'From invitation to attendance report',
      steps: [
        { title: 'Keep it private',      description: 'Publish an unlisted event page, reachable only by its link.' },
        { title: 'Control registration', description: 'Share an invite code, and switch on approval if you want to review each registration.' },
        { title: 'Collect what you need', description: 'Employee ID, department, location or dietary needs on the registration form.' },
        { title: 'Badge and admit',      description: 'Print badges and check guests in by QR code at the venue.' },
        { title: 'Report back',          description: 'Export attendance and registration reports for your stakeholders.' },
      ],
    },
    useCases: {
      eyebrow: 'Use cases', title: 'For every corporate event',
      items: [
        { title: 'Town halls & offsites',   description: 'Internal events with controlled access and check-in.' },
        { title: 'Product launches',        description: 'Invite-only launches with badges and reporting.' },
        { title: 'Partner & customer events', description: 'Invite-code registration with on-site check-in.' },
        { title: 'Training & L&D sessions', description: 'Seat-limited internal workshops with completion certificates.' },
      ],
    },
    faqs: [
      { question: 'Can I make a corporate event invite-only?',
        answer: 'Yes. Make the event private so it is reachable only by its link, and require an invite code to register. To review every registration before it is confirmed, switch on approval.' },
      { question: 'Will a private event appear in public event listings?',
        answer: 'No. Private events are left out of the RegisterDesk event listings and are kept out of search engines; guests reach them through the link you share.' },
      { question: 'Can team members have different permissions?',
        answer: 'Yes. Invite admins, managers, check-in staff and finance roles, each with scoped permissions.' },
      { question: 'Can I export attendance reports?',
        answer: 'Yes. Export attendance and registration reports to share with stakeholders.' },
      { question: 'Can I collect employee IDs or department details?',
        answer: 'Yes. Add the fields your company needs — employee ID, department, office location, dietary needs — to the registration form, and export the responses with the attendee list.' },
    ],
    related: {
      eyebrow: 'Keep exploring', title: 'Related pages',
      links: [
        { label: 'Event management software', href: '/event-management-software', description: 'One workspace for every stage of an event.' },
        { label: 'Event registration platform', href: '/event-registration-platform', description: 'Registration forms and guest data your company needs.' },
        { label: 'Conferences', href: '/solutions/conferences', description: 'Agendas, speakers and sessions for larger events.' },
      ],
    },
    cta: STD_CTA('Run your next corporate event on RegisterDesk.', 'Start free with controlled access built in.'),
  },

  // RD-SEO-B1 — fundraising EVENTS and donations. Verified modes: a fundraising event "with
  // donations" (registrations + a linked campaign, wizard flow 'fundraising') or "donation only"
  // (a campaign page) — lib/events/builder/stepRegistry. A linked campaign shows raised, donors
  // and goal progress (shared/donation/LinkedCampaignSection). Campaigns link only to fundraising
  // events; race tools (bibs, results) are sports-event features.
  fundraisers: {
    slug: 'fundraisers', breadcrumbLabel: 'Fundraisers & NGOs',
    seo: {
      title:       'Fundraising Events & Online Donations for NGOs | RegisterDesk',
      description: 'Fundraising events and online donations for NGOs — charity runs and galas with registrations, linked donation campaigns, and 80G receipts where configured.',
    },
    hero: {
      eyebrow: 'Fundraisers & NGOs', headline: 'Fundraising events and donation campaigns',
      subheadline: 'Run a charity run, gala or community drive with registrations and a linked donation campaign — or a donation-only campaign — with secure payments and 80G receipts where configured.',
      primaryCta: 'startFree', secondaryCta: 'bookDemo', screenshotId: 'finance',
    },
    overview: {
      eyebrow: 'Fundraising', title: 'Registrations and donations, on one page',
      paragraphs: [
        'NGOs, trusts and community groups raise funds in two ways, and RegisterDesk supports both as fundraising events. An event with donations combines registrations — free or paid passes — with a donation campaign on the same page. A donation-only campaign is a page of its own, for supporters who simply want to give.',
        'A charity run, a walkathon, a gala dinner or a community drive can be set up as an event with donations: participants register for their pass, and supporters donate to the linked campaign, which shows how much has been raised, how many people have given and progress towards its goal. Race tools such as bib numbers and published results belong to sports events, so a timed race is best run as a sports event.',
        'Donations are one-off gifts, collected securely through Razorpay. Where your organization has configured 80G details, donors receive an 80G receipt, and every donation is kept in a donor record. Public campaigns are listed on the Causes page alongside events, and a linked campaign is shown publicly only while its event is public.',
      ],
    },
    showcase: {
      eyebrow: 'Built for giving', title: 'Raise funds with receipts and donor records',
      subtitle: 'Everything a campaign needs to collect and account for donations.', screenshotId: 'finance',
      highlights: [
        { iconKey: 'fundraiser', title: 'Events with donations', description: 'Registrations and a donation campaign on one page.' },
        { iconKey: 'invoice',    title: '80G receipts',          description: 'Issue 80G tax receipts where configured.' },
        { iconKey: 'crm',        title: 'Donor CRM',             description: 'Keep a record of every donor.' },
      ],
    },
    capabilities: {
      eyebrow: 'Capabilities', title: 'Everything a fundraiser needs',
      subtitle: 'Collect, receipt, and account for every donation.',
      items: [
        { iconKey: 'fundraiser', title: 'Events with donations',   description: 'Free or paid passes, with a linked donation campaign.' },
        { iconKey: 'reuse',      title: 'Donation campaigns',      description: 'Donation-only campaign pages where supporters make one-off donations.' },
        { iconKey: 'payments',   title: 'Secure payments',         description: 'Collect registrations and donations through secure checkout.' },
        { iconKey: 'invoice',    title: '80G receipts',            description: 'Issue 80G tax receipts where configured.' },
        { iconKey: 'reports',    title: 'Goal progress',           description: 'A linked campaign shows amount raised, donors and progress to its goal.' },
        { iconKey: 'crm',        title: 'Donor CRM',               description: 'A record of every donor and contribution.' },
      ],
    },
    workflow: {
      eyebrow: 'How it works', title: 'From cause to receipt',
      steps: [
        { title: 'Choose the format',  description: 'An event with donations, or a donation-only campaign.' },
        { title: 'Set up passes',      description: 'Free or paid passes for participants and guests, each with its own capacity.' },
        { title: 'Describe the cause', description: 'Set up the donation campaign supporters will give to, with its goal.' },
        { title: 'Publish and share',  description: 'Registration and the campaign share one page; public campaigns are listed on Causes.' },
        { title: 'Receipt and record', description: 'Donors receive receipts — 80G where configured — and every donation is kept in a donor record.' },
      ],
    },
    useCases: {
      eyebrow: 'Use cases', title: 'For every cause',
      items: [
        { title: 'Charity runs & walkathons', description: 'Participant registration with a donation campaign on the same page.' },
        { title: 'Galas & dinners',           description: 'Paid passes for guests, with donations alongside.' },
        { title: 'Community drives',          description: 'Donation-only campaigns with secure online giving.' },
      ],
    },
    faqs: [
      { question: 'Can I combine event registration and donations?',
        answer: 'Yes. Create a fundraising event with donations: participants register for free or paid passes, and the linked donation campaign appears on the same page with the amount raised and progress towards its goal. It is shown publicly only while the event is public.' },
      { question: 'Should a charity run be a sports event or a fundraising event?',
        answer: 'Choose a fundraising event when you want registrations and donations on one page. Choose a sports event when the race needs bib numbers, timing chips and published results — donation campaigns link only to fundraising events.', href: '/solutions/sports' },
      { question: 'Can donors receive 80G receipts?',
        answer: 'Yes, where your organization has configured its 80G details.' },
      // OWNER-APPROVED (decision B) — donation refunds are issued only by a RegisterDesk super administrator
      // (app/api/organizer/donations/[donationId]/refund answers 403 to anyone else) through the payment gateway.
      { question: 'How are donation refunds handled?',
        answer: 'Donation refunds are issued only by the RegisterDesk team, under the RegisterDesk refund policy; organizers do not issue them. Approved refunds are paid to the original payment method, and a request is not a guarantee of a refund.', href: '/refund-policy' },
      { question: 'Where will supporters find my campaign?',
        answer: 'Every public campaign has its own shareable page and is listed on the Causes page.', href: '/causes' },
    ],
    related: {
      eyebrow: 'Keep exploring', title: 'Related pages',
      links: [
        { label: 'Discover causes',        href: '/causes',                 description: 'See public donation campaigns on RegisterDesk.' },
        { label: 'Sports events',          href: '/solutions/sports',       description: 'Timed races with bibs, timing chips and results.' },
        { label: 'Event booking platform', href: '/event-booking-platform', description: 'Publish a fundraising event page people can share and book from.' },
        { label: 'Pricing',                href: '/pricing',                description: 'Free to create and publish; see how capacity is charged.' },
      ],
    },
    cta: STD_CTA('Start your next fundraiser on RegisterDesk.', 'Start free and collect registrations and donations securely.'),
  },
}

export function getSolutionPage(slug: string): SolutionPageConfig | undefined {
  return SOLUTION_PAGES[slug]
}
