// OP-A2 · PAY-8 — what the donation webhook (app/api/razorpay/webhook) keeps of a signed Razorpay event.
//
// The event document (paymentEvents/{key}) exists for idempotency, tracing, reconciliation and security
// investigation. It previously stored the FULL raw body of every event on the account — registration and
// licence payments included — with the payer's email, phone, VPA, card / bank details and free-form notes.
// Nothing reads that payload back (no recovery or dispute workflow does), so it now keeps only:
//   • the ids that link the event to RegisterDesk records and to the gateway (event, payment, order, refund);
//   • the money facts (amount, currency, status, refunded amount, captured flag, method);
//   • failure / refund diagnostics (error code / reason, acquirer references such as ARN / RRN);
//   • the two RegisterDesk routing notes (donationId, attemptId) — never any other note.
// The exact signed bytes stay provable through `bodySha256` on the same document.
// Pure and server-only.

type Obj = Record<string, unknown>

const obj = (v: unknown): Obj | null => (v && typeof v === 'object' && !Array.isArray(v) ? v as Obj : null)
const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 && v.length <= 200 ? v : null)
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
const bool = (v: unknown): boolean | null => (typeof v === 'boolean' ? v : null)

/** The RegisterDesk routing note naming a donation — a ROUTING HINT only (the browser's checkout can set it). */
export function donationIdFromPaymentNotes(payment: unknown): string | null {
  const notes = obj(obj(payment)?.notes)
  return str(notes?.donationId)
}

/** Acquirer references (ARN / RRN / UPI transaction id) — reconciliation evidence, never personal data. */
function acquirerRefs(v: unknown): Obj | null {
  const a = obj(v)
  if (!a) return null
  const out: Obj = {}
  for (const k of ['arn', 'rrn', 'upi_transaction_id', 'auth_code', 'bank_transaction_id']) {
    const s = str(a[k])
    if (s) out[k] = s
  }
  return Object.keys(out).length ? out : null
}

function paymentSummary(v: unknown): Obj | null {
  const p = obj(v)
  if (!p) return null
  const notes = obj(p.notes)
  return {
    id: str(p.id), order_id: str(p.order_id), amount: num(p.amount), currency: str(p.currency), status: str(p.status),
    method: str(p.method), captured: bool(p.captured), amount_refunded: num(p.amount_refunded), refund_status: str(p.refund_status),
    error_code: str(p.error_code), error_reason: str(p.error_reason), created_at: num(p.created_at),
    acquirer_data: acquirerRefs(p.acquirer_data),
    notes: { donationId: str(notes?.donationId), attemptId: str(notes?.attemptId) },
  }
}

function refundSummary(v: unknown): Obj | null {
  const r = obj(v)
  if (!r) return null
  const notes = obj(r.notes)
  return {
    id: str(r.id), payment_id: str(r.payment_id), amount: num(r.amount), currency: str(r.currency), status: str(r.status),
    speed_processed: str(r.speed_processed), created_at: num(r.created_at), error_reason: str(r.error_reason),
    acquirer_data: acquirerRefs(r.acquirer_data),
    notes: { donationId: str(notes?.donationId), attemptId: str(notes?.attemptId) },
  }
}

/** The minimum of a signed webhook body that is kept on its event document (see header). */
export function summarizeDonationWebhookPayload(body: unknown): Obj {
  const b = obj(body) ?? {}
  const payload = obj(b.payload) ?? {}
  return {
    event: str(b.event),
    created_at: num(b.created_at),
    payment: paymentSummary(obj(payload.payment)?.entity),
    refund: refundSummary(obj(payload.refund)?.entity),
  }
}
