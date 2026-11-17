// EMAIL-REL-2 — the acknowledgement a PAID attendee receives while the registration awaits the organizer's approval.
//
// It states exactly three things: the payment was received, the registration is waiting for the organizer's approval,
// and it is NOT confirmed yet — so there is no ticket, no QR code and no joining details in it. The confirmation (with the
// ticket) is the existing approval email, sent when the organizer approves; a rejection is the existing rejection email.
// Rendered by the engine (sendCustomEmail): no provider method. Organizer-supplied text is escaped.

import { emailShell, metaRow, escHtml } from '@/lib/email/templates/base'
import type { CustomEmailParams } from '@/lib/email/provider'

export interface RegistrationPendingApprovalParams {
  to:            string
  attendeeName:  string
  eventName:     string
  passName:      string
  /** Pre-formatted amount received, e.g. "₹1,500.00". */
  amountPaid:    string
}

export const pendingApprovalSubject = (eventName: string) => `Payment received — registration awaiting approval: ${eventName}`

export function renderPendingApprovalEmail(p: RegistrationPendingApprovalParams): CustomEmailParams {
  const subject = pendingApprovalSubject(p.eventName)
  const body = `
    <h1 style="margin:0 0 6px;font-size:22px;font-weight:700;color:#111827;line-height:1.3;">Payment received</h1>
    <p style="margin:0 0 18px;font-size:14px;color:#6b7280;line-height:1.6;">
      Hi <strong style="color:#111827;">${escHtml(p.attendeeName || 'there')}</strong>, we have received your payment for
      <strong style="color:#111827;">${escHtml(p.eventName)}</strong>.
      Your registration is <strong style="color:#111827;">waiting for the organiser&rsquo;s approval</strong> and is
      <strong style="color:#111827;">not confirmed yet</strong>.
    </p>
    <div style="background:#f9fafb;border:1px solid #e5e7eb;border-radius:10px;padding:16px 20px;margin:0 0 18px;">
      <table cellpadding="0" cellspacing="0" border="0" role="presentation" width="100%">
        ${metaRow('Event', p.eventName)}
        ${p.passName ? metaRow('Pass', p.passName) : ''}
        ${p.amountPaid ? metaRow('Amount received', p.amountPaid) : ''}
        ${metaRow('Status', 'Awaiting organiser approval')}
      </table>
    </div>
    <p style="margin:0;font-size:13.5px;color:#6b7280;line-height:1.7;">
      Your ticket and QR code will be emailed to you once the organiser approves your registration. Please do not use
      this email as a ticket. If the registration is not approved, you will be told by email.
    </p>
  `
  return { to: p.to, subject, html: emailShell(subject, body) }
}
