// Phase 5F.2 — the event-cancellation WhatsApp, platform level (Super Admin only; enforced HERE on the server).
//   GET  → the stored record (strictly parsed), the template identity it must be bound to, and whether it may send now
//   POST { action: 'verify', reason }          → ask META whether the registry's EVENT_CANCELLED template is approved and
//                                                record the answer (never a typed-in status; no write if Meta is unreachable)
//   POST { action: 'enable' | 'disable', reason } → the platform switch (enable requires a valid verified approval)
// Every write goes through businessConfig.updateSection (versioned, configuration audit) with an admin-audit row staged
// in the same transaction. Nothing here enables any event; no Meta credential is ever returned.

import { NextRequest, NextResponse } from 'next/server'
import { requireSuperAdmin } from '@/lib/admin/financialGuard'
import { isMetaConfigured } from '@/lib/whatsapp/config'
import { NO_STORE, readJson } from '@/lib/whatsappTemplates/http'
import { readCancellationWhatsAppPlatform, verifyCancellationWhatsAppTemplate, setCancellationWhatsAppEnabled } from '@/lib/whatsapp/eventCancellation'
import { cancellationTemplateIdentity, platformGateProblem, approvalProblem, approvalFreshness } from '@/lib/whatsapp/eventCancellationPolicy'
import { getCancellationNoticeHealth } from '@/lib/notifications/cancellationMonitoring'
import { adminDb } from '@/lib/firebase/admin'

async function verifierDisplayName(uid: string): Promise<string | null> {
  if (!uid || !/^[A-Za-z0-9_-]{1,128}$/.test(uid)) return null
  try {
    const name = (await adminDb.collection('users').doc(uid).get()).get('name')
    return typeof name === 'string' && name.trim() ? name.trim().slice(0, 80) : null
  } catch { return null }
}

export async function GET(req: NextRequest): Promise<NextResponse> {
  const gate = await requireSuperAdmin(req)
  if (gate.response) return gate.response
  const p = await readCancellationWhatsAppPlatform()
  return NextResponse.json({
    identity: cancellationTemplateIdentity(),
    unavailable: p.loadFailed,
    state: p.loadFailed ? 'unreadable' : p.parsed.state,
    record: p.parsed.config,
    ...(p.parsed.state === 'malformed' ? { problems: p.parsed.errors } : {}),
    platformProblem: p.loadFailed ? 'platform_config_unreadable' : platformGateProblem(p.parsed),
    approvalProblem: p.loadFailed ? 'platform_config_unreadable' : p.parsed.state === 'ok' ? approvalProblem(p.parsed.config) : `platform_${p.parsed.state}`,
    metaConfigured: isMetaConfigured(),
    // Phase 5F.3 — freshness decided with SERVER time (the client's countdown is informational), and read-only counts
    // of cancellation notices from the outbox. A counting failure never hides the approval state.
    freshness: approvalFreshness(p),
    monitoring: await getCancellationNoticeHealth().catch(() => null),
    // 5F.3.1 (F7) — the verifying Super Admin's display NAME (users/{uid}.name only — no email, no other field), so the
    // panel need not show a truncated uid. Super Admin only (this route); absent / unreadable ⇒ null (the uid is shown).
    verifierName: await verifierDisplayName(p.loadFailed ? '' : p.parsed.config.verifiedBy),
  }, { headers: NO_STORE })
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  const gate = await requireSuperAdmin(req)
  if (gate.response) return gate.response
  const parsed = await readJson(req)
  if (!parsed.ok) return parsed.response
  const { action, reason: rawReason } = parsed.body
  const reason = typeof rawReason === 'string' ? rawReason.trim() : ''
  if (reason.length < 5 || reason.length > 500) return NextResponse.json({ error: 'Give a reason for the change (5–500 characters).', code: 'REASON_REQUIRED' }, { status: 400, headers: NO_STORE })
  if (action === 'verify') {
    const r = await verifyCancellationWhatsAppTemplate(gate.uid, reason)
    if (!r.ok) return NextResponse.json({ error: r.error, code: r.code }, { status: r.status, headers: NO_STORE })
    return NextResponse.json({
      ok: true, version: r.version, record: r.record, approved: r.decision.kind === 'approved',
      ...(r.decision.kind === 'not_approved' ? { detail: r.decision.detail } : {}),
    }, { headers: NO_STORE })
  }
  if (action === 'enable' || action === 'disable') {
    const r = await setCancellationWhatsAppEnabled(gate.uid, action === 'enable', reason)
    if (!r.ok) return NextResponse.json({ error: r.error, code: r.code }, { status: r.status, headers: NO_STORE })
    return NextResponse.json({ ok: true, version: r.version, record: r.record }, { headers: NO_STORE })
  }
  return NextResponse.json({ error: "action must be 'verify', 'enable' or 'disable'.", code: 'INVALID' }, { status: 400, headers: NO_STORE })
}
