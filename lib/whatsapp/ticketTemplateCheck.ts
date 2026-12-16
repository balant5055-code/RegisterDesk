// Does the template Meta holds match what RegisterDesk will send? PURE (no I/O).
//
// `registerdesk_event_ticket` is written by hand in WhatsApp Manager and described by hand in the registry; nothing
// keeps the two in step. A wrong language code or a different number of variables is refused by Meta for every
// attendee, so scripts/verify-wa-ticket-template.ts compares them before the registry entry is made 'active'.

import type { WhatsAppTemplateDefinition } from './registry'

export interface MetaTemplateForCheck {
  name?: string; language?: string; status?: string; category?: string
  parameter_format?: string
  components?: { type?: string; format?: string; text?: string; buttons?: { type?: string; url?: string }[] }[]
}

/** Every difference that matters, in plain words. Empty ⇒ it is safe to send. */
export function ticketTemplateMismatches(entry: WhatsAppTemplateDefinition, meta: MetaTemplateForCheck): string[] {
  const out: string[] = []
  const want = (label: string, actual: string | undefined, expected: string) => {
    if ((actual || 'none') !== expected) out.push(`${label}: Meta has "${actual || 'none'}", RegisterDesk needs "${expected}"`)
  }
  want('Template name', meta.name, entry.templateName)
  want('Language', meta.language, entry.language)
  want('Category', meta.category?.toLowerCase(), entry.category)
  want('Status', meta.status?.toUpperCase(), 'APPROVED')
  // Named parameters need a different request; RegisterDesk sends numbered ones.
  if (meta.parameter_format) want('Variable style', meta.parameter_format.toUpperCase(), 'POSITIONAL')

  const part = (type: string) => meta.components?.find(c => c.type?.toUpperCase() === type)
  want('Header', part('HEADER')?.format?.toUpperCase(), entry.headerMedia ? 'IMAGE' : 'none')
  const vars = [...new Set([...(part('BODY')?.text ?? '').matchAll(/\{\{\s*([^}]+?)\s*\}\}/g)].map(m => m[1]))].sort()
  want('Body variables', vars.join(', '), entry.requiredVariables.map((_, i) => String(i + 1)).join(', '))
  if (part('BUTTONS')?.buttons?.some(b => /\{\{/.test(b.url ?? ''))) out.push('Buttons: a button link has a variable, which RegisterDesk does not send')
  return out
}
