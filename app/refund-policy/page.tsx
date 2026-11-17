// Phase P.3 — /refund-policy page. Server Component.

import type { Metadata } from 'next'
import { LegalPage } from '@/components/marketing/legal/LegalPage'
import { OWNERSHIP_SENTENCE } from '@/lib/marketing/ownership'
import { buildMetadata, organizationJsonLd, breadcrumbJsonLd } from '@/lib/marketing/seo'

export const metadata: Metadata = buildMetadata({
  title:       'Refund Policy | RegisterDesk',
  description: 'How refunds work on RegisterDesk for event registrations, donations, registration capacity and optional services.',
  path:        '/refund-policy',
})

export default function RefundPolicyPage() {
  const jsonLd = [
    organizationJsonLd(),
    breadcrumbJsonLd([{ name: 'Home', path: '/' }, { name: 'Refund Policy', path: '/refund-policy' }]),
  ]
  return (
    <>
    <LegalPage
      title="Refund Policy"
      // OWNER-APPROVED (decision B, 2026-11-17) — the process the code implements: organizers REQUEST registration refunds
      // (RefundRequestPanel → /api/organizer/registrations/[id]/refund-requests); only a RegisterDesk super administrator
      // issues a refund (registration, donation, capacity and service refund routes). Nothing is refunded automatically.
      intro={`${OWNERSHIP_SENTENCE} This policy explains how refunds work on RegisterDesk. Each organizer publishes the refund terms for their event. Refunds are processed by the RegisterDesk team: the organizer requests a refund for a registration from their dashboard, RegisterDesk reviews it, and approved refunds are paid to the original payment method.`}
      sections={[
        { heading: 'Event registrations and tickets', body: [
          'Each organizer publishes the refund terms for their event. If you registered for an event, review that event’s terms and contact its organizer to ask for a refund.',
          'Organizers do not issue refunds themselves. The organizer requests a refund for a registration from their dashboard, the RegisterDesk team reviews the request, and approved refunds are paid to the original payment method. Submitting a request does not guarantee a refund.',
        ] },
        { heading: 'Donations', body: [
          // Donation refunds: a super administrator only (app/api/organizer/donations/[donationId]/refund), via the gateway.
          'Donation refunds are issued only by the RegisterDesk team; organizers do not issue them. Approved donation refunds are paid to the original payment method. Donors can contact the organizer of the campaign or reach RegisterDesk through our contact page.',
        ] },
        { heading: 'Registration capacity and optional services', body: [
          // Replaces the retired one-time event licence (tiers retired 7 October 2026). lib/licensing/capacityChange: a decrease
          // is a NEW charge and never refunds an earlier payment; lib/wallet/serviceRequestRules: unused registrations, WhatsApp,
          // certificate, photo and badge units can be REQUESTED after closure, within the event's refund request window, with a
          // deduction on WhatsApp / certificate / photo units; a super administrator approves, paid back to the original payment.
          'Creating and publishing an event is free. Registration capacity above the free allowance and optional services are paid for per event, with no subscriptions or recurring billing. Nothing is refunded automatically.',
          'Reducing an event’s capacity does not refund capacity already paid for; a reduction is a separate charge. After an event is closed, its organizer can request a refund of unused prepaid units from the Event Wallet within the event’s refund request window. A deduction applies to unused WhatsApp, certificate and photo units, as shown when the request is made.',
          'The RegisterDesk team reviews each request, and approved refunds are paid to the original payment method. Any other refund of these payments is decided by the RegisterDesk team, or made where required by law.',
        ] },
        { heading: 'How to request a refund', body: [
          'Attendees should contact the organizer of the event they registered for; the organizer can request a refund for the registration from their dashboard. Organizers request refunds of unused prepaid units from the Event Wallet. Donors, and organizers with questions about capacity or service payments, can reach us through our contact page.',
        ] },
      ]}
    />
    <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd) }} />
    </>
  )
}
