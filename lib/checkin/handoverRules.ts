// RD-CHECKIN-AUDIT Gap B — the PURE rules of an offline handover, shared by the server (lib/checkin/handover)
// and the gate UI. No I/O, no SDK: safe in the browser bundle.

/** How long an approval may be used to sync. Long enough for a slow uplink; short enough not to linger. */
export const HANDOVER_TTL_MS      = 12 * 60 * 60_000
export const HANDOVER_MAX_TICKETS = 500
export const HANDOVER_REASON_MIN  = 3
export const HANDOVER_REASON_MAX  = 300

/** Who may approve a handover: the owner, or a holder of `registrations` (admin / manager). Never a gate role. */
export function canApproveHandover(ctx: { isOwner: boolean; permissions: readonly string[] }): boolean {
  return ctx.isOwner || ctx.permissions.includes('registrations')
}

/** A ticket code exactly as the scan route normalises it, or null when it could not be one. */
export function normalizeHandoverTicket(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const v = raw.trim().toUpperCase()
  return v && v.length <= 64 && /^[A-Z0-9_-]+$/.test(v) ? v : null
}
