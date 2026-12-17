# WhatsApp QR ticket: release and real-device check

The registration WhatsApp carries the attendee's entry QR as an image, in place of the text-only confirmation.
It is closed by two locks, and both must be open before anything changes for attendees:

1. `EVENT_TICKET_QR.metaStatus` in `lib/whatsapp/registry.ts` (`active` since 2026-12-17, after Meta approved it).
2. The `whatsappTicketQr` switch in Admin, Business Configuration (default off).

**No step marked [APPROVAL] may be done without the owner's explicit approval for that step.**

## Who receives what

| Booking | Messages | Units |
|---|---|---|
| One attendee | 1, with their QR | 1 |
| Team with member tickets (`teamMembersV2` on when it was booked) | 1 per attendee, each with their own QR | 1 per attendee |
| Team without member tickets | 1, to the lead. The team shares a single QR | 1 |

A member's message goes to the number entered for them. Without a usable number it goes to the team lead, with the
member's name on the image. A member who sent STOP gets nothing on WhatsApp.

## 1. The template in Meta

Required, exactly:

| Field | Value |
|---|---|
| Name | `registerdesk_event_ticket` |
| Language | English (`en`), not English (US) `en_US` |
| Category | Utility |
| Header | Image |
| Body | exactly two variables: `{{1}}` attendee name, `{{2}}` event name |
| Buttons | none, or buttons without a variable |
| Status | Approved |

Compare in WhatsApp Manager, or **[APPROVAL]** run the read-only check with the production WhatsApp credentials in the
environment. It makes one read request to Meta and sends no message:

    npx tsx scripts/verify-wa-ticket-template.ts

Expected: `MATCH`. The script cannot judge meaning: read the body text it prints and confirm that `{{1}}` is the person
and `{{2}}` the event. If anything differs, stop.

## 2. Before any message: scan the image itself

Run from the worktree. It writes sample images with invented data:

    set QR_SAMPLE_OUT=C:\temp\ticket.png
    npx vitest run tests/unit/whatsappTicketQr.test.ts

Open the English, Tamil, Hindi and long-name samples on one phone and scan them with another, at normal and at low
brightness. Any QR reader should show text beginning `RD:`. The check-in scanner will refuse these samples, which is
correct: they belong to no registration.

## 3. Real-device check [APPROVAL]

Do this after the release is deployed with the switch still off. **The switch applies to the whole platform:** while it
is on, every registration confirmed on any event with WhatsApp gets the QR message. Choose a quiet time.

Prepare:
- one test event owned by RegisterDesk: unlisted, free, manual approval on, WhatsApp on, at least 10 WhatsApp messages
  available;
- phones that belong to the team and whose owners agreed: one Android, one iPhone;
- a note of the event's WhatsApp messages used so far.

| # | Do | Expect |
|---|---|---|
| 1 | Switch off. Register phone A, then approve | The usual text confirmation. Used: +1 |
| 2 | Turn `whatsappTicketQr` on. Register phone A again, do not approve | No message |
| 3 | Approve it | One message: image, correct name and event. Used: +1 |
| 4 | Compare the code under the QR with the registration in the dashboard | Identical |
| 5 | Scan phone A's screen with the check-in scanner: first in the chat, then opened full screen | Opens the right attendee. Check them in once |
| 6 | Scan again | Already checked in |
| 7 | Save the image, forward it to the iPhone, scan it there | Still scans |
| 8 | Dark mode, low brightness, data saver on | Image loads and scans |
| 9 | Register on an event with a Tamil name, then a Hindi name; approve | Names are readable and correctly joined; QR scans |
| 10 | Open Communications, WhatsApp logs | One row per message, reaching Delivered, then Read |
| 11 | Turn the switch off. Register and approve once more | The usual text confirmation again |

Team check, only when `teamMembersV2` is also approved for launch. Member tickets work only while that switch stays on,
so do not turn it on just for a test:

| # | Do | Expect |
|---|---|---|
| T1 | Book a team of 3: lead on phone A, member 2 on phone B, member 3 without a number. Approve | Phone A gets two messages (lead, member 3); phone B gets one |
| T2 | Compare the three codes | All different |
| T3 | Check in member 2 | Only member 2 is checked in |
| T4 | Messages used | +3 |

**Stop and turn the switch off if:** a QR opens the wrong person, anyone gets two messages for one ticket, the count of
messages used differs from the messages received, or an image does not scan.

## 4. Turning it off

Turn `whatsappTicketQr` off in Business Configuration. No deployment is needed. New confirmations are the original text
message. Member messages still queued are dropped without being sent or charged. QR images already delivered stay valid:
they hold the attendee's normal ticket code.

## Organizer-branded tickets

The ticket picture and the ticket PDF can carry the organizer's logo, name and contact number instead of the RegisterDesk
design (`lib/tickets/ticketBranding.ts` holds the rules, `lib/tickets/brandedTicket.ts` decides and renders). The QR value,
check-in, who may open a ticket, and whether a message is sent are the same either way.

A ticket is branded only when all of these hold; otherwise it keeps the RegisterDesk design:

1. **Platform switch** `featureFlags.brandedTickets` (Super Admin › Business Configuration), default off.
2. **Event switch** for that ticket, WhatsApp or PDF (event › Communications, or Communication Center › WhatsApp
   preferences). Stored in `ticketBranding.surfaces` on the event and its draft; never chosen means on.
3. **A usable logo and organizer name.** The event's organizer logo, else the one in Settings. PNG or JPG, at most
   2048 × 2048 px and 5 MB, uploaded to RegisterDesk. WebP, SVG, GIF and links to other websites are not used.

The WhatsApp picture also needs the `whatsappTicketQr` switch and every check that message already has. Branding switches
send nothing by themselves.

**Nothing is stored.** The picture and PDF are made in memory for each request or message. No file, URL, database record or
cache of them exists in RegisterDesk. Only the WhatsApp picture leaves the server, uploaded to Meta to send the message;
Meta keeps uploaded media under its own policy.

**Scripts.** Latin, Tamil and Devanagari (Hindi, Marathi) are drawn. An event or organizer name in another script keeps the
RegisterDesk design; an attendee, venue or pass name in another script is left out of the branded ticket.
