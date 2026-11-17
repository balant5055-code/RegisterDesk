// M1-3 — the attendee dashboard's data load, with the session-expiry rule. Browser-safe and
// dependency-injected (fetch / navigation / "still current?"), so it runs in node tests.
//
// Four requests run in parallel (summary + three recent lists). If ANY of them answers 401,
// the session has expired: ONE redirect to /attendee/login?next=<this page> (through the shared
// once-only latch, so the shell's own check cannot add a second), and no error is shown.
// Otherwise the existing behaviour holds: the totals fail independently ("unavailable", never
// 0) and a failed list shows the page error.

import type { Page, AttendeeRegistration, AttendeeDonation, AttendeeCertificate, AttendeeSummary } from '@/lib/attendee/data'
import { attendeeFetchJson, redirectToAttendeeLogin, type FetchLike } from '@/lib/attendee/sessionExpiry'

export const DASHBOARD_RECENT_LIMIT = 6
export const SUMMARY_UNAVAILABLE = 'Totals are temporarily unavailable.'
export const LISTS_FAILED        = 'Failed to load your account data.'

export interface DashboardLists {
  registrations: AttendeeRegistration[]
  donations:     AttendeeDonation[]
  certificates:  AttendeeCertificate[]
}

export type DashboardLoad =
  | { kind: 'loaded'; summary: AttendeeSummary | null; summaryError: string | null; lists: DashboardLists | null; listsError: string | null }
  | { kind: 'redirected' }   // 401 — this load navigated to login
  | { kind: 'suppressed' }   // 401 — a redirect was already issued (or this load is stale)
  | { kind: 'stale' }        // finished after unmount / a newer load — ignore

export async function loadAttendeeDashboard(deps: {
  fetchImpl?:  FetchLike
  replace:     (href: string) => void
  currentPath: () => string
  isCurrent:   () => boolean
}): Promise<DashboardLoad> {
  const q = `?limit=${DASHBOARD_RECENT_LIMIT}`
  const [summary, regs, dons, certs] = await Promise.all([
    attendeeFetchJson<AttendeeSummary>('/api/attendee/summary', deps.fetchImpl),
    attendeeFetchJson<Page<AttendeeRegistration>>(`/api/attendee/registrations${q}`, deps.fetchImpl),
    attendeeFetchJson<Page<AttendeeDonation>>(`/api/attendee/donations${q}`, deps.fetchImpl),
    attendeeFetchJson<Page<AttendeeCertificate>>(`/api/attendee/certificates${q}`, deps.fetchImpl),
  ])

  if ([summary, regs, dons, certs].some(r => r.kind === 'expired')) {
    return redirectToAttendeeLogin(deps.replace, deps.currentPath(), deps.isCurrent) ? { kind: 'redirected' } : { kind: 'suppressed' }
  }
  if (!deps.isCurrent()) return { kind: 'stale' }

  const listsOk = regs.kind === 'ok' && dons.kind === 'ok' && certs.kind === 'ok'
  return {
    kind:         'loaded',
    summary:      summary.kind === 'ok' ? summary.data : null,
    summaryError: summary.kind === 'ok' ? null : SUMMARY_UNAVAILABLE,
    lists:        listsOk ? { registrations: regs.data.items, donations: dons.data.items, certificates: certs.data.items } : null,
    listsError:   listsOk ? null : LISTS_FAILED,
  }
}
