// READ-ONLY. Compares Meta's copy of the WhatsApp event ticket template with the registry entry RegisterDesk sends.
// One GET to the Graph API; sends no message, writes nothing, and never prints the token.
//
//   npx tsx scripts/verify-wa-ticket-template.ts
//
// Needs META_ACCESS_TOKEN and META_BUSINESS_ACCOUNT_ID in the environment. Exit code: 0 = exact match, 1 = not.

import { WHATSAPP_TEMPLATE_REGISTRY } from '../lib/whatsapp/registry'
import { ticketTemplateMismatches, type MetaTemplateForCheck } from '../lib/whatsapp/ticketTemplateCheck'

async function main(): Promise<number> {
  const token = process.env.META_ACCESS_TOKEN, waba = process.env.META_BUSINESS_ACCOUNT_ID
  if (!token || !waba) { console.error('META_ACCESS_TOKEN and META_BUSINESS_ACCOUNT_ID are required.'); return 1 }
  const entry = WHATSAPP_TEMPLATE_REGISTRY.EVENT_TICKET_QR
  const url = new URL(`https://graph.facebook.com/${process.env.META_API_VERSION || 'v21.0'}/${waba}/message_templates`)
  url.searchParams.set('name', entry.templateName)
  url.searchParams.set('fields', 'name,language,status,category,parameter_format,components')
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000) })
  const json = await res.json().catch(() => null) as { data?: MetaTemplateForCheck[]; error?: { code?: number; message?: string } } | null
  if (!res.ok) { console.error(`Meta refused the request: HTTP ${res.status} · code ${json?.error?.code ?? '-'} · ${json?.error?.message ?? '-'}`); return 1 }

  // The name filter also returns names that merely contain it.
  const found = (json?.data ?? []).filter(t => t.name === entry.templateName)
  if (!found.length) { console.error(`Meta has no template named "${entry.templateName}".`); return 1 }
  for (const t of found) {
    console.log(`Meta: ${t.name} · ${t.language} · ${t.category} · ${t.status}`)
    for (const c of t.components ?? []) console.log(`  ${c.type}${c.format ? ` (${c.format})` : ''}${c.text ? `: ${c.text}` : ''}`)
  }
  const mismatches = ticketTemplateMismatches(entry, found.find(t => t.language === entry.language) ?? found[0])
  if (mismatches.length) { console.error(`NOT READY:\n${mismatches.map(m => `  - ${m}`).join('\n')}`); return 1 }
  console.log('MATCH: the template is approved and is exactly what RegisterDesk sends.')
  console.log('Read the body text above once more: {{1}} must be the attendee name and {{2}} the event name.')
  return 0
}

main().then(code => { process.exitCode = code }, err => { console.error(err instanceof Error ? err.message : err); process.exitCode = 1 })
