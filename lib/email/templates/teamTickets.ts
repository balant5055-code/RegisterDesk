// Team Registration 2.0 · Phase 7 — the "Team tickets" block of the LEADER's confirmation / approval email.
//
// Rendered ONLY when the sender attached `teamTickets`, which it does only for a member-model booking with
// teamMembersV2 on. Every other email is byte-identical to before. Names, places in the team and each member's own
// ticket link — never anyone's email or phone. All values escaped; links are server-built absolute URLs.

import type { TeamTicketsEmail } from '../provider'
import { escHtml, escAttr } from './base'

export function teamTicketsBlock(t: TeamTicketsEmail | undefined): string {
  if (!t || t.members.length === 0) return ''
  const rows = t.members.map(m => `
        <tr>
          <td style="padding:7px 12px 7px 0;font-size:13px;color:#111827;font-weight:600;vertical-align:top;">${escHtml(m.name)}${m.role === 'leader' ? ' <span style="font-weight:400;color:#6b7280;">(leader)</span>' : ''}</td>
          <td style="padding:7px 12px 7px 0;font-size:12px;color:#6b7280;vertical-align:top;white-space:nowrap;">Member ${m.memberIndex} of ${m.teamSize}</td>
          <td style="padding:7px 12px 7px 0;font-size:12px;color:#111827;font-family:'Courier New',Courier,monospace;vertical-align:top;">${escHtml(m.ticketCode)}</td>
          <td style="padding:7px 0;font-size:12px;vertical-align:top;white-space:nowrap;"><a href="${escAttr(m.ticketPageUrl)}" style="color:#4F46E5;font-weight:600;">Ticket</a></td>
        </tr>`).join('')
  return `
    <div data-team-tickets style="background:#f9fafb;border-radius:10px;padding:16px 20px;margin:0 0 22px;border:1px solid #f3f4f6;">
      <p style="margin:0 0 4px;font-size:13px;font-weight:700;color:#111827;">Team tickets &mdash; ${escHtml(t.teamName || 'Your team')}</p>
      <p style="margin:0 0 10px;font-size:12px;color:#4b5563;line-height:1.5;">Every member has their own ticket and checks in individually. Share each person their own ticket link.</p>
      <table cellpadding="0" cellspacing="0" border="0" role="presentation" width="100%">${rows}
      </table>
    </div>
  `
}
