'use client'

// RD-SRCH-NTF WP2 · CP5 — the Super Admin review panel for service-purchase admin emails.
//
// Purchase recovery (lib/notifications/purchaseRecovery.ts) never re-sends a legacy admin email whose outcome it
// cannot prove; it marks the claim `needs_review`, adds a bell item that links here, and keeps the Platform Monitor
// warning `purchase_email_reviews_open` up until each review is RESOLVED. This panel is the way to resolve them:
//   • Acknowledge      — record that a Super Admin has seen it (an optional note);
//   • Re-sent manually — an ATTESTATION that the email was re-sent OUTSIDE RegisterDesk: an explicit confirmation and
//                        a note of at least 10 characters, exactly what the route requires.
// It reads and writes only through GET/POST /api/admin/purchase-email-reviews (Super Admin only; every rule is
// enforced again there). It never sends an email, and it shows no address and no stored error text.

import { useCallback, useEffect, useState } from 'react'
import { Loader2 } from 'lucide-react'
import { auth } from '@/lib/firebase/auth'
import { StatusPill, TableFrame, THead, Th, TBody, Tr, Td, TableStateRow, ErrorBanner } from '@/components/admin'
import { useConfirm } from '@/components/ui'
import { useToast } from '@/components/ui/Toast'

export interface PurchaseEmailReviewRow {
  orderId: string
  eventId: string | null
  reason: string
  detectedAt: string | null
  adminErrorCount: number
}

/** Plain-language reasons — the same meanings as REVIEW_TEXT in lib/notifications/purchaseRecovery.ts. */
export const REVIEW_REASON_LABEL: Record<string, string> = {
  no_admin_recipients:     'No Super Admin recipient was configured when it was sent',
  legacy_failed_ambiguous: 'Recorded as failed, but delivery is uncertain',
  legacy_sending:          'Sending started but no outcome was recorded',
  interrupted:             'Sending was interrupted before an outcome was recorded',
  legacy_unknown:          'The old send record is incomplete',
}

/** The route's own limits (app/api/admin/purchase-email-reviews/route.ts). */
export const MIN_ATTESTATION_NOTE = 10
export const MAX_NOTE = 500

const BUTTON = 'inline-flex items-center gap-1.5 rounded-lg border border-border bg-card px-2.5 py-1 text-[12.5px] font-medium text-foreground hover:bg-muted disabled:opacity-60'
const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' }) : '—')

async function call(method: 'GET' | 'POST', body?: Record<string, unknown>) {
  const u = auth.currentUser
  if (!u) return { ok: false as const, status: 401, body: { error: 'Not signed in.' } as Record<string, unknown> }
  const token = await u.getIdToken()
  const res = await fetch('/api/admin/purchase-email-reviews', {
    method,
    headers: { authorization: `Bearer ${token}`, ...(method === 'POST' ? { 'content-type': 'application/json' } : {}) },
    ...(method === 'POST' ? { body: JSON.stringify(body) } : {}),
    cache: 'no-store',
  }).catch(() => null)
  if (!res) return { ok: false as const, status: 0, body: { error: 'Network error — please try again.' } as Record<string, unknown> }
  const json = await res.json().catch(() => ({})) as Record<string, unknown>
  return { ok: res.ok, status: res.status, body: json }
}

export default function PurchaseEmailReviews() {
  const { confirm, prompt } = useConfirm()
  const { showToast } = useToast()
  const [rows, setRows]       = useState<PurchaseEmailReviewRow[]>([])
  const [capped, setCapped]   = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError]     = useState<string | null>(null)
  const [denied, setDenied]   = useState(false)
  const [busy, setBusy]       = useState<string | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    const r = await call('GET')
    if (r.ok) {
      const data = r.body as unknown as { reviews: PurchaseEmailReviewRow[]; capped: boolean }
      setRows(Array.isArray(data.reviews) ? data.reviews : [])
      setCapped(data.capped === true)
    } else if (r.status === 403) {
      setDenied(true)
    } else {
      setError(typeof r.body.error === 'string' ? r.body.error : `Request failed (${r.status})`)
    }
    setLoading(false)
  }, [])
  useEffect(() => { const t = setTimeout(() => { void load() }, 0); return () => clearTimeout(t) }, [load])

  const resolve = async (row: PurchaseEmailReviewRow, resolution: 'acknowledged' | 'resent_manually') => {
    let note = ''
    if (resolution === 'resent_manually') {
      const ok = await confirm({
        title:   'Confirm a manual re-send',
        message: `Only continue if you have already re-sent the purchase email for order ${row.orderId} OUTSIDE RegisterDesk. RegisterDesk does not send anything from here; this records your confirmation.`,
        confirmLabel: 'I re-sent it',
      })
      if (!ok) return
      const v = await prompt({
        title:    'How was it re-sent?',
        message:  `Required, at least ${MIN_ATTESTATION_NOTE} characters (for example who sent it, to whom and when).`,
        required: true, multiline: true,
      })
      if (v === null) return
      note = v.trim()
      if (note.length < MIN_ATTESTATION_NOTE) { showToast(`The note must be at least ${MIN_ATTESTATION_NOTE} characters.`, 'error'); return }
    } else {
      const v = await prompt({
        title:   'Acknowledge this review',
        message: 'Optional note for the audit log.',
        multiline: true,
      })
      if (v === null) return
      note = v.trim()
    }
    if (note.length > MAX_NOTE) { showToast(`The note must be at most ${MAX_NOTE} characters.`, 'error'); return }

    setBusy(row.orderId)
    const r = await call('POST', {
      orderId: row.orderId, resolution,
      ...(note ? { note } : {}),
      ...(resolution === 'resent_manually' ? { operatorConfirmed: true } : {}),
    })
    setBusy(null)
    if (r.ok) showToast(resolution === 'acknowledged' ? 'Review acknowledged.' : 'Manual re-send recorded.', 'success')
    else showToast(typeof r.body.error === 'string' ? r.body.error : `Action failed (${r.status})`, 'error')
    await load()
  }

  return (
    <section className="space-y-2" aria-labelledby="purchase-email-reviews-heading">
      <div>
        <h2 id="purchase-email-reviews-heading" className="text-[14px] font-semibold text-foreground">Purchase emails needing review</h2>
        <p className="text-[12.5px] text-muted-foreground">
          Service-purchase admin emails whose delivery could not be proven. They are never re-sent automatically.
          Resolving one here clears it from the Platform Monitor warning; nothing is sent or deleted.
        </p>
      </div>
      {denied ? (
        <p className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-[12.5px] text-muted-foreground">Reviewing purchase emails is limited to Super Admins.</p>
      ) : (
        <>
          {error && <ErrorBanner>{error}</ErrorBanner>}
          <TableFrame minWidth="min-w-[860px]">
            <THead><Th>Order</Th><Th>Event</Th><Th>Why it needs review</Th><Th>Detected</Th><Th align="right">Recorded errors</Th><Th>Resolution</Th></THead>
            <TBody>
              {loading ? <TableStateRow colSpan={6}><Loader2 className="mx-auto size-5 animate-spin" /></TableStateRow>
                : rows.length === 0 ? <TableStateRow colSpan={6}>No purchase emails need review.</TableStateRow>
                : rows.map(row => (
                  <Tr key={row.orderId}>
                    <Td className="font-mono text-[11.5px] text-foreground">{row.orderId}</Td>
                    <Td className="font-mono text-[11.5px] text-muted-foreground">{row.eventId ?? '—'}</Td>
                    <Td className="max-w-[280px] text-[12px] text-muted-foreground">
                      <StatusPill tone="warning">needs review</StatusPill>
                      <span className="mt-1 block">{REVIEW_REASON_LABEL[row.reason] ?? row.reason.replace(/_/g, ' ')}</span>
                    </Td>
                    <Td className="text-[12px] text-muted-foreground">{when(row.detectedAt)}</Td>
                    <Td align="right" className="tabular-nums text-foreground">{row.adminErrorCount}</Td>
                    <Td>
                      <div className="flex flex-wrap gap-1.5">
                        <button type="button" className={BUTTON} disabled={busy !== null} onClick={() => void resolve(row, 'acknowledged')}>
                          {busy === row.orderId && <Loader2 className="size-3 animate-spin" aria-hidden />}Acknowledge
                        </button>
                        <button type="button" className={BUTTON} disabled={busy !== null} onClick={() => void resolve(row, 'resent_manually')}>
                          Re-sent manually
                        </button>
                      </div>
                    </Td>
                  </Tr>
                ))}
            </TBody>
          </TableFrame>
          {capped && <p className="text-[12px] text-muted-foreground">Showing the first 200 open reviews. Resolve these to see the rest.</p>}
        </>
      )}
    </section>
  )
}
