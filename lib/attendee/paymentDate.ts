// PAID_AT-2 — the attendee's payment date: ONE projection (server) and ONE wording + format (UI). Pure; no server
// imports, so the list, the detail service and both client views share it.
//
// The backend (PAID_AT-1) records two optional fields on a paid registration, written once at settlement:
//   paidAt        — a Firestore Timestamp
//   paidAtSource  — 'gateway_capture' (a capture time the provider documents) | 'settlement' (the server's settlement /
//                   confirmation time — Razorpay documents no capture time, so every Razorpay payment is 'settlement')
// Legacy registrations have neither.
//
// Wording is truthful: only a gateway capture time is "Paid on"; a settlement time is "Payment confirmed" (it is when
// RegisterDesk confirmed the payment, not necessarily the moment the money moved); without either, the registration
// date is shown as "Registered". Dates are formatted in Asia/Kolkata, explicitly, so the list and the detail page (and
// every browser) show the same calendar day. Event dates are NOT formatted here.

import { toISO } from '@/lib/reports/format'

export type PaidAtSource = 'gateway_capture' | 'settlement'
export const ATTENDEE_DATE_TIMEZONE = 'Asia/Kolkata'

const SOURCES: ReadonlySet<string> = new Set<PaidAtSource>(['gateway_capture', 'settlement'])

/** SERVER — the two approved fields from a stored registration: both valid, or both null (never a half pair). */
export function attendeePaidAtFields(reg: { paidAt?: unknown; paidAtSource?: unknown } | null | undefined): { paidAt: string | null; paidAtSource: PaidAtSource | null } {
  const iso = toISO(reg?.paidAt)
  const src = typeof reg?.paidAtSource === 'string' && SOURCES.has(reg.paidAtSource) ? reg.paidAtSource as PaidAtSource : null
  return iso && src ? { paidAt: iso, paidAtSource: src } : { paidAt: null, paidAtSource: null }
}

export type AttendeeDateKind = 'paid' | 'confirmed' | 'registered'
export interface AttendeeDisplayDate { kind: AttendeeDateKind; label: 'Paid on' | 'Payment confirmed' | 'Registered'; iso: string }

const validIso = (v: unknown): string | null => (typeof v === 'string' && v && Number.isFinite(Date.parse(v)) ? v : null)

/**
 * UI — which date to show and how to word it (re-validated here: a value received is never trusted blindly).
 * paidAt + gateway_capture → "Paid on"; paidAt + settlement → "Payment confirmed"; otherwise the registration date
 * ("Registered"); nothing valid → null (the caller shows "—", never "Invalid Date").
 */
export function attendeeDisplayDate(d: { paidAt?: unknown; paidAtSource?: unknown; registeredAt?: unknown }): AttendeeDisplayDate | null {
  const paid = validIso(d.paidAt)
  if (paid && d.paidAtSource === 'gateway_capture') return { kind: 'paid', label: 'Paid on', iso: paid }
  if (paid && d.paidAtSource === 'settlement') return { kind: 'confirmed', label: 'Payment confirmed', iso: paid }
  const reg = validIso(d.registeredAt)
  return reg ? { kind: 'registered', label: 'Registered', iso: reg } : null
}

const IST_DATE = new Intl.DateTimeFormat('en-IN', { timeZone: ATTENDEE_DATE_TIMEZONE, day: 'numeric', month: 'short', year: 'numeric' })

/** UI — "12 Nov 2026" in Asia/Kolkata for a registration / payment instant; "—" for anything invalid. */
export function formatAttendeeDate(iso: unknown): string {
  const ms = typeof iso === 'string' && iso ? Date.parse(iso) : NaN
  return Number.isFinite(ms) ? IST_DATE.format(new Date(ms)) : '—'
}
