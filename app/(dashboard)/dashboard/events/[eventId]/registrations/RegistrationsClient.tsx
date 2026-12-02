'use client'

import { useState, useEffect, useMemo, useRef } from 'react'
import { useSearchParams }           from 'next/navigation'
import { useAuth }               from '@/components/auth/AuthProvider'
import Link                      from 'next/link'
import { cn }                    from '@/lib/utils/cn'
import { accent }                from '@/lib/dashboard/accents'
import { csvCell as csvEscape }  from '@/lib/utils/csv'
import {
  buildRegistrationExportColumns, buildRegistrationExportRow, exportCellValue,
} from '@/lib/registrations/exportColumns'
import { hasPaymentRecord, refundLabel, totalRefundedPaise } from '@/lib/registrations/paymentDisplay'
import { formatExactINR } from '@/lib/finance/format'
import { summarizePricing, couponCellText, formatPaise } from '@/lib/registrations/couponDisplay'
import {
  Search, Filter, Download, Upload, X, ChevronLeft, ChevronRight,
  Users, CheckCircle, Clock, XCircle, RotateCcw,
  Ticket, Mail, Phone, Calendar, Tag, Eye, Send, Loader2,
  FileDown, BanIcon, Undo2, ChevronDown, ChevronUp,
  AlertTriangle, History, RotateCw, Pencil, CreditCard, Copy, Check,
  IdCard, Radio,
} from 'lucide-react'
import type { SerializedRegistration, RegistrationsApiResponse } from '@/app/api/organizer/events/[eventId]/registrations/route'
import { registrationStatusCls } from '@/lib/ui/statusColors'
// RD-EVENT-21 · ONE precedence rule for the identifier mirrors, one vocabulary for
// the three credentials. Pure — nothing here reads Firestore.
import {
  resolveIdentifierValue, resolveTimingTag, identifierPatch,
  identifierColumnMode, identifierColumnLabel, emptyIdentifierText, showTimingTagColumn,
  IDENTIFIER_UNASSIGNED, TIMING_TAG_GENERIC_LABEL, IDENTIFIER_GENERIC_LABEL,
  allowedNumbersForPass,
  type EventIdentity,
} from '@/lib/registrations/identity'
import { identifierAssignmentBlockedBy } from '@/lib/identifiers/eligibility'
import { useConfirm } from '@/components/ui/ConfirmDialog'
import { useFocusTrap } from '@/lib/hooks/useFocusTrap'
import { RegistrationDocumentsPanel } from '@/components/registrations/RegistrationDocumentsPanel'
import type { ResendEmailResponse, EmailStatusResponse } from '@/app/api/organizer/registrations/[registrationId]/resend-email/route'
import type { CancelRegistrationResponse } from '@/app/api/organizer/registrations/[registrationId]/cancel/route'
import type { RestoreRegistrationResponse } from '@/app/api/organizer/registrations/[registrationId]/restore/route'
import type { AuditLogResponse, SerializedAuditEntry } from '@/app/api/organizer/registrations/[registrationId]/audit/route'
import { RefundRequestPanel } from '@/components/registrations/RefundRequestPanel'
import type { EditRegistrationResponse } from '@/app/api/organizer/registrations/[registrationId]/route'
import type { UndoCheckInResponse } from '@/app/api/organizer/registrations/[registrationId]/undo-checkin/route'
import type { BulkActionResponse }   from '@/app/api/organizer/events/[eventId]/registrations/bulk/route'
import type { CreateBulkJobResponse, SerializedBulkJob } from '@/app/api/organizer/events/[eventId]/registrations/bulk-jobs/route'
import type { ProcessBulkJobResponse } from '@/app/api/organizer/events/[eventId]/registrations/bulk-jobs/[jobId]/process/route'
import { ImportParticipantsDrawer }  from './ImportParticipantsDrawer'
import ParticipantWorkspace360       from './ParticipantWorkspace360'
import { TeamRosterPanel, TeamMembersButton } from './TeamMembers'
import type { BulkApproveResponse }  from '@/app/api/organizer/registrations/bulk-approve/route'
import type { BulkRejectResponse }   from '@/app/api/organizer/registrations/bulk-reject/route'
import type { ApproveRegistrationResponse } from '@/app/api/organizer/registrations/[registrationId]/approve/route'
import type { RejectRegistrationResponse }  from '@/app/api/organizer/registrations/[registrationId]/reject/route'
import { resolveRegistrationOrderId } from '@/lib/registrations/paymentIdentifiers'

// ─── Types ────────────────────────────────────────────────────────────────────

type SortKey = 'registeredAt' | 'name' | 'status'
type SortDir = 'asc' | 'desc'

// ─── Helpers ──────────────────────────────────────────────────────────────────

const editInputCls = 'w-full rounded-lg border border-border bg-background px-3 py-2 text-[13px] text-foreground outline-none focus:ring-2 focus:ring-primary/30'

function fmtDate(iso: string | null): string {
  if (!iso) return '—'
  return new Date(iso).toLocaleDateString('en-IN', {
    day: '2-digit', month: 'short', year: 'numeric',
    hour: '2-digit', minute: '2-digit',
  })
}

function fmtDateShort(iso: string | null): string {
  if (!iso) return '—'
  return new Date(iso).toLocaleDateString('en-IN', {
    day: '2-digit', month: 'short', year: 'numeric',
  })
}

const STATUS_LABELS: Record<string, string> = {
  confirmed:  'Confirmed',
  pending:    'Pending',
  cancelled:  'Cancelled',
  waitlisted: 'Waitlisted',
  rejected:   'Rejected',
}

function statusMeta(status: string): { label: string; cls: string } {
  return {
    label: STATUS_LABELS[status] ?? status,
    cls:   registrationStatusCls[status] ?? 'bg-muted text-muted-foreground',
  }
}

/**
 * A gateway identifier — long, opaque, and the thing an operator pastes into the Razorpay
 * dashboard when reconciling. Monospace so character-level differences are visible, and
 * copyable because retyping "pay_QxKf82hAsdLm01" by hand is how reconciliation goes wrong.
 */
function IdRow({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <div className="flex items-start gap-3 border-b border-border/40 px-4 py-3 last:border-0">
      <div className="min-w-0 flex-1">
        <p className="text-[12px] font-semibold uppercase tracking-wider text-muted-foreground">{label}</p>
        <p className="mt-0.5 break-all font-mono text-[12px] font-medium text-foreground">{value}</p>
      </div>
      <button
        type="button"
        onClick={() => {
          void navigator.clipboard?.writeText(value).then(() => {
            setCopied(true)
            setTimeout(() => setCopied(false), 1600)
          }).catch(() => { /* clipboard blocked — the value is still selectable */ })
        }}
        aria-label={`Copy ${label}`}
        className="mt-0.5 shrink-0 rounded-md border border-border p-1.5 text-muted-foreground transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {copied ? <Check className="size-3.5 text-emerald-600" aria-hidden /> : <Copy className="size-3.5" aria-hidden />}
      </button>
    </div>
  )
}

/** A plain label/value row inside the payment card. */
function PayRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-start gap-3 border-b border-border/40 px-4 py-3 last:border-0">
      <div className="min-w-0">
        <p className="text-[12px] font-semibold uppercase tracking-wider text-muted-foreground">{label}</p>
        <p className="mt-0.5 text-[13px] font-medium text-foreground">{value}</p>
      </div>
    </div>
  )
}

// PL-A8 · P3-1 — exact to the paisa (was rounded to whole rupees: a ₹499.50 charge or a ₹125.50 partial refund read
// ₹500 / ₹126 in the drawer the organizer refunds from). Whole amounts keep their short form ("₹500").
function fmtINR(paise: number): string {
  if (paise === 0) return 'Free'
  return formatExactINR(paise, { trimZeroPaise: true })
}

function auditActionLabel(action: string): string {
  switch (action) {
    case 'created':     return 'Registration created'
    case 'email_sent':  return 'Ticket email sent'
    case 'email_resent': return 'Ticket email resent'
    case 'cancelled':   return 'Registration cancelled'
    case 'restored':    return 'Registration restored'
    case 'checked_in':       return 'Checked in'
    case 'check_in_undone':  return 'Check-in undone'
    case 'refunded':         return 'Refund issued'
    case 'approved':    return 'Registration approved'
    case 'rejected':    return 'Registration rejected'
    case 'updated':     return 'Details edited'
    default:            return action
  }
}

function auditActionColor(action: string): string {
  switch (action) {
    case 'cancelled':   return 'text-red-700'
    case 'restored':    return 'text-emerald-800'
    case 'checked_in':       return 'text-sky-800'
    case 'check_in_undone':  return 'text-sky-700'
    case 'refunded':         return 'text-amber-800'
    case 'email_sent':
    case 'email_resent': return 'text-violet-800'
    case 'approved':    return 'text-emerald-800'
    case 'rejected':    return 'text-rose-800'
    case 'updated':     return 'text-indigo-800'
    default:            return 'text-muted-foreground'
  }
}

/** The only load-error codes this screen recognises; anything else becomes `unavailable`. */
const KNOWN_LOAD_ERRORS = new Set(['forbidden', 'not-found', 'signed-out', 'unavailable'])

// RD-EVENT-12 · `isExactSearch` is gone. It decided, in the BROWSER, whether a query
// could be resolved server-side — and everything it judged "not exact" triggered an
// `all=true` load of up to 2,000 registrations to filter locally. Classification now
// happens once, on the server, in lib/registrations/search.ts, where it belongs: the
// client no longer has an opinion about how a query is resolved.

// Selection export. Uses THE canonical column definition — the same one the server route
// uses — so the two "Export CSV" buttons no longer produce different data for the same
// registrations. Only the row SOURCE differs (the selected rows already in memory here,
// a streamed Firestore query there).
function exportToCsv(
  rows:        SerializedRegistration[],
  slug:        string,
  fieldLabels: Record<string, string>,
  eventId:     string,
) {
  const columns = buildRegistrationExportColumns(fieldLabels)
  const ctx     = { eventId, eventSlug: slug, fieldLabels }

  const line = (cells: (string | number)[]) => cells.map(csvEscape).join(',')
  const body = rows.map(r => {
    const row = buildRegistrationExportRow(r as unknown as Record<string, unknown>, ctx)
    return line(columns.map(c => exportCellValue(row[c.key] ?? null, c.type)))
  })

  // Leading BOM so Excel reads UTF-8: without it Tamil/Hindi names and ₹ arrive mojibake.
  // The server export always had this; this path did not.
  const csv  = '﻿' + [line(columns.map(c => c.label)), ...body].join('\r\n') + '\r\n'
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' })
  const url  = URL.createObjectURL(blob)
  const a    = document.createElement('a')
  a.href     = url
  a.download = `registrations-${slug}-${new Date().toISOString().slice(0, 10)}.csv`
  a.click()
  URL.revokeObjectURL(url)
}

// ─── Stat Card ────────────────────────────────────────────────────────────────

function StatChip({
  icon: Icon, label, value, color,
}: {
  icon: React.ElementType; label: string; value: number; color: string
}) {
  return (
    <div className="flex items-center gap-3 rounded-xl border border-border bg-card px-4 py-3.5 shadow-sm">
      <div className={`flex size-9 shrink-0 items-center justify-center rounded-lg ${color}`}>
        <Icon className="size-4" aria-hidden />
      </div>
      <div>
        <p className="text-[12px] font-semibold uppercase tracking-wider text-muted-foreground">{label}</p>
        <p className="text-[22px] font-bold tabular-nums text-foreground">{value}</p>
      </div>
    </div>
  )
}

// ─── Confirmation Dialog ──────────────────────────────────────────────────────

function ConfirmDialog({
  title,
  body,
  confirmLabel,
  cancelLabel = 'Keep Registration',
  confirmCls,
  onConfirm,
  onCancel,
  loading,
}: {
  title:         string
  body:          React.ReactNode
  confirmLabel:  string
  cancelLabel?:  string
  confirmCls:    string
  onConfirm:     () => void
  onCancel:      () => void
  loading:       boolean
}) {
  const dialogRef = useFocusTrap<HTMLDivElement>()
  return (
    <>
      {/* Backdrop — z-40 beneath the modal at z-50 */}
      <div className="fixed inset-0 z-40 bg-black/50" onClick={onCancel} aria-hidden />
      {/* Modal — z-50 */}
      <div className="fixed inset-0 z-50 flex items-center justify-center p-4 pointer-events-none">
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className="pointer-events-auto w-full max-w-sm rounded-2xl border border-border bg-background p-6 shadow-2xl"
      >
        <div className="mb-3 flex items-start gap-3">
          <div className="flex size-9 shrink-0 items-center justify-center rounded-full bg-red-100">
            <AlertTriangle className="size-4 text-red-600" aria-hidden />
          </div>
          <div>
            <p className="text-[14.5px] font-bold text-foreground">{title}</p>
            <div className="mt-1 text-[13px] leading-relaxed text-muted-foreground">{body}</div>
          </div>
        </div>
        <div className="mt-5 flex justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            disabled={loading}
            className="rounded-xl border border-border px-4 py-2 text-[14px] font-medium hover:bg-muted/50 disabled:opacity-50"
          >
            {cancelLabel}
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={loading}
            className={cn(
              'flex items-center gap-1.5 rounded-xl px-4 py-2 text-[14px] font-semibold text-white disabled:opacity-50',
              confirmCls,
            )}
          >
            {loading && <Loader2 className="size-3.5 animate-spin" aria-hidden />}
            {confirmLabel}
          </button>
        </div>
      </div>
      </div>
    </>
  )
}

// ─── Registration Drawer ──────────────────────────────────────────────────────

function RegistrationDrawer({
  reg,
  eventId,
  fieldLabels,
  token,
  identity,
  onClose,
  onUpdate,
}: {
  reg:         SerializedRegistration
  eventId:     string
  fieldLabels: Record<string, string>
  token:       string
  /** The event's identity vocabulary; null when it could not be read. */
  identity:    EventIdentity | null
  onClose:     () => void
  onUpdate:    (updates: Partial<SerializedRegistration>) => void
}) {
  const formResponses = reg.attendee.formResponses as Record<string, unknown> | null | undefined
  const { confirm } = useConfirm()
  // RD-ORGANIZER-01 P0-4: trap Tab within the drawer, focus the first control on open, and
  // restore focus to the trigger on close (the shared hook the ConfirmDialog already uses).
  const drawerRef = useFocusTrap<HTMLDivElement>()

  // ── Local state (updates immediately after actions) ───────────────────────
  const [localStatus,        setLocalStatus]        = useState(reg.status)
  const [localPaymentStatus, setLocalPaymentStatus] = useState(reg.paymentStatus)

  // Sync if parent re-renders with different values (e.g., after re-fetch)
  /* eslint-disable react-hooks/set-state-in-effect -- prop→state sync */
  useEffect(() => { setLocalStatus(reg.status) },        [reg.status])
  useEffect(() => { setLocalPaymentStatus(reg.paymentStatus) }, [reg.paymentStatus])

  const [localCheckedIn, setLocalCheckedIn] = useState(reg.checkedIn)
  useEffect(() => { setLocalCheckedIn(reg.checkedIn) }, [reg.checkedIn])

  // RD-EVENT-21 · the identifier now has ONE owner inside the drawer.
  // It used to live in <ParticipantWorkspace360>, which meant the value shown at the
  // top of the drawer and the value the identifier panel was editing were two pieces
  // of state that could disagree after an action. The panel is now controlled.
  const [identValue, setIdentValue] = useState<string | null>(resolveIdentifierValue(reg))
  useEffect(() => { setIdentValue(resolveIdentifierValue(reg)) }, [reg])
  /* eslint-enable react-hooks/set-state-in-effect */

  const timingTag  = resolveTimingTag(reg)
  const identLabel = identity?.identifierLabel ?? reg.identifier?.label ?? IDENTIFIER_GENERIC_LABEL
  const tagLabel   = identity?.tagLabel ?? TIMING_TAG_GENERIC_LABEL
  // An identifier is only OFFERED where the engine would accept one. A cancelled or
  // rejected registration is terminal to the identifier engine (RD-EVENT-19A), so the
  // drawer must not present controls the server is certain to refuse.
  const identBlocked = identifierAssignmentBlockedBy(reg)
  // RD-BIB-01 - which numbers this participant's pass allows. Resolved from the
  // event configuration the drawer already has, by the same pure functions the
  // engine uses, so the hint and the refusal can never disagree.
  const allowed = allowedNumbersForPass(identity, reg.passId)

  // ── Edit attendee details ──────────────────────────────────────────────────
  const responseEntries = Object.entries(formResponses ?? {})
    .filter(([, v]) => v == null || ['string', 'number', 'boolean'].includes(typeof v))
  const [editing,   setEditing]   = useState(false)
  const [savingEdit, setSavingEdit] = useState(false)
  const [editError, setEditError] = useState<string | null>(null)
  const [eName,  setEName]  = useState(reg.attendee.name)
  const [eEmail, setEEmail] = useState(reg.attendee.email)
  const [ePhone, setEPhone] = useState(reg.attendee.phone ?? '')
  const [eResp,  setEResp]  = useState<Record<string, string>>(
    () => Object.fromEntries(responseEntries.map(([k, v]) => [k, v == null ? '' : String(v)])),
  )

  const editDirty =
    eName !== reg.attendee.name ||
    eEmail !== reg.attendee.email ||
    ePhone !== (reg.attendee.phone ?? '') ||
    responseEntries.some(([k, v]) => eResp[k] !== (v == null ? '' : String(v)))

  function resetEdit() {
    setEName(reg.attendee.name)
    setEEmail(reg.attendee.email)
    setEPhone(reg.attendee.phone ?? '')
    setEResp(Object.fromEntries(responseEntries.map(([k, v]) => [k, v == null ? '' : String(v)])))
    setEditError(null)
  }

  async function cancelEdit() {
    if (editDirty && !(await confirm({ message: 'Discard your unsaved changes?', tone: 'danger' }))) return
    resetEdit()
    setEditing(false)
  }

  // Warn on tab close while there are unsaved edits.
  useEffect(() => {
    if (!editing || !editDirty) return
    const handler = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = '' }
    window.addEventListener('beforeunload', handler)
    return () => window.removeEventListener('beforeunload', handler)
  }, [editing, editDirty])

  async function handleSaveEdit() {
    if (savingEdit || !token) return
    setSavingEdit(true)
    setEditError(null)
    try {
      // Send only changed primitive responses, merged over the originals.
      const mergedResponses: Record<string, unknown> = { ...(formResponses ?? {}) }
      for (const [k] of responseEntries) mergedResponses[k] = eResp[k]

      const res = await fetch(`/api/organizer/registrations/${reg.id}`, {
        method:  'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body:    JSON.stringify({
          name:  eName,
          email: eEmail,
          phone: ePhone,
          responses: mergedResponses,
          expectedUpdatedAt: reg.updatedAt,
        }),
      })
      const body = await res.json() as EditRegistrationResponse
      if (!res.ok || !body.success) {
        throw new Error(body.error ?? 'Could not save changes')
      }
      if (body.registration) {
        onUpdate({ attendee: body.registration.attendee, updatedAt: body.registration.updatedAt })
      }
      setEditing(false)
    } catch (err) {
      setEditError(err instanceof Error ? err.message : 'Could not save changes')
    } finally {
      setSavingEdit(false)
    }
  }

  // ── Undo Check-In ─────────────────────────────────────────────────────────
  const [confirmUndo, setConfirmUndo] = useState(false)
  const [undoing,     setUndoing]     = useState(false)
  const [undoError,   setUndoError]   = useState<string | null>(null)

  async function handleUndoCheckIn() {
    if (undoing || !token) return
    setUndoing(true)
    setUndoError(null)
    try {
      const res  = await fetch(`/api/organizer/registrations/${reg.id}/undo-checkin`, {
        method:  'POST',
        headers: { Authorization: `Bearer ${token}` },
      })
      const body = await res.json() as UndoCheckInResponse
      if (body.success) {
        setLocalCheckedIn(false)
        onUpdate({ checkedIn: false, checkedInAt: null })
        setConfirmUndo(false)
      } else {
        setUndoError(body.error ?? 'Failed to undo check-in.')
        setConfirmUndo(false)
      }
    } catch {
      setUndoError('Network error. Please try again.')
      setConfirmUndo(false)
    } finally {
      setUndoing(false)
    }
  }

  const sm = statusMeta(localStatus)

  // ── Email ───────────────────────────────────────────────────────────────────
  const [emailSending,  setEmailSending]  = useState(false)
  const [emailFeedback, setEmailFeedback] = useState<{ ok: boolean; msg: string } | null>(null)

  // PL-A9B · P2-2 — the confirmation's ACTUAL delivery state (the durable outbox), read through the organizer's own
  // authorized route; status only (no attendee data travels here).
  const [delivery, setDelivery] = useState<EmailStatusResponse | null>(null)
  const [deliveryTick, setDeliveryTick] = useState(0)
  useEffect(() => {
    if (!token) return
    let alive = true
    fetch(`/api/organizer/registrations/${reg.id}/resend-email`, { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store' })
      .then(r => r.json() as Promise<EmailStatusResponse>)
      .then(b => { if (alive && b.success) setDelivery(b) })
      .catch(() => { /* the badge falls back to the registration's own emailStatus */ })
    return () => { alive = false }
  }, [token, reg.id, deliveryTick])

  async function handleResendEmail() {
    if (emailSending || !token || delivery?.resendCoolingDown) return
    setEmailSending(true)
    setEmailFeedback(null)
    try {
      const res  = await fetch(`/api/organizer/registrations/${reg.id}/resend-email`, {
        method:  'POST',
        headers: { Authorization: `Bearer ${token}` },
      })
      const body = await res.json() as ResendEmailResponse
      setEmailFeedback(
        body.success
          ? { ok: true,  msg: 'Email sent successfully.' }
          : { ok: false, msg: body.error ?? 'Failed to send email.' },
      )
    } catch {
      setEmailFeedback({ ok: false, msg: 'Network error. Please try again.' })
    } finally {
      setEmailSending(false)
      setDeliveryTick(t => t + 1)          // re-read the state (and the server's resend cooldown)
    }
  }

  // ── Download helpers ────────────────────────────────────────────────────────
  //
  // FILENAMES CARRY THE EDIT VERSION. Both PDFs are generated on demand from the current
  // registration, so the bytes are always current — but the filename used to be derived only
  // from the ticket code, which does NOT change when an organizer corrects an attendee's
  // name. Every download therefore landed on an identical filename, so the browser saved
  // `ticket-RD-X (1).pdf` beside the original and opening `ticket-RD-X.pdf` showed the OLD
  // name. Stamping the version makes each correction a distinct file.
  const docVersion = (reg.updatedAt ?? '').replace(/[^0-9]/g, '').slice(0, 14) || 'v1'

  /** Read the server's actual error instead of replacing it with a fixed string. */
  async function describeFailure(res: Response, fallback: string): Promise<string> {
    try {
      const body = await res.json() as { error?: string }
      if (typeof body.error === 'string' && body.error.trim()) return body.error
    } catch { /* not JSON — fall through */ }
    return `${fallback} (${res.status})`
  }

  function saveBlob(blob: Blob, filename: string): void {
    const url = URL.createObjectURL(blob)
    const a   = document.createElement('a')
    a.href     = url
    a.download = filename
    a.click()
    URL.revokeObjectURL(url)
  }

  // ── PDF download ────────────────────────────────────────────────────────────
  const [pdfLoading, setPdfLoading] = useState(false)
  const [pdfError,   setPdfError]   = useState<string | null>(null)

  async function handleDownloadPdf() {
    if (pdfLoading || !token) return
    setPdfLoading(true)
    setPdfError(null)
    try {
      // `v` defeats any intermediary that ignores `no-store`; the server ignores the param.
      const res = await fetch(`/api/tickets/${reg.id}/pdf?v=${encodeURIComponent(docVersion)}`, {
        headers: { Authorization: `Bearer ${token}` },
        cache:   'no-store',
      })
      if (!res.ok) {
        setPdfError(await describeFailure(res, 'Could not generate ticket PDF.'))
        return
      }
      saveBlob(await res.blob(), `ticket-${reg.ticketCode}-${docVersion}.pdf`)
    } catch {
      setPdfError('Network error. Please try again.')
    } finally {
      setPdfLoading(false)
    }
  }

  // ── Receipt download (paid registrations only) ───────────────────────────
  const [receiptLoading, setReceiptLoading] = useState(false)
  const [receiptError,   setReceiptError]   = useState<string | null>(null)

  async function handleDownloadReceipt() {
    if (receiptLoading || !token) return
    setReceiptLoading(true)
    setReceiptError(null)
    try {
      const res = await fetch(`/api/receipts/${reg.id}?v=${encodeURIComponent(docVersion)}`, {
        headers: { Authorization: `Bearer ${token}` },
        cache:   'no-store',
      })
      if (!res.ok) {
        setReceiptError(await describeFailure(res, 'Could not generate receipt.'))
        return
      }
      saveBlob(await res.blob(), `receipt-${reg.ticketCode}-${docVersion}.pdf`)
    } catch {
      setReceiptError('Network error. Please try again.')
    } finally {
      setReceiptLoading(false)
    }
  }

  // One derivation per open drawer — pure, no query, no read.
  const pricing = summarizePricing(reg)
  const showReceipt = reg.amount > 0 && (reg.paymentStatus === 'paid' || reg.paymentStatus === 'refunded')

  // ── Cancel ──────────────────────────────────────────────────────────────────
  const [confirmCancel, setConfirmCancel] = useState(false)
  const [cancelling,    setCancelling]    = useState(false)
  const [cancelError,   setCancelError]   = useState<string | null>(null)

  async function handleCancel() {
    setCancelling(true)
    setCancelError(null)
    try {
      const res  = await fetch(`/api/organizer/registrations/${reg.id}/cancel`, {
        method:  'POST',
        headers: { Authorization: `Bearer ${token}` },
      })
      const body = await res.json() as CancelRegistrationResponse
      if (body.success) {
        setLocalStatus('cancelled')
        onUpdate({ status: 'cancelled' })
        setConfirmCancel(false)
      } else {
        setCancelError(body.error ?? 'Failed to cancel registration.')
        setConfirmCancel(false)
      }
    } catch {
      setCancelError('Network error. Please try again.')
      setConfirmCancel(false)
    } finally {
      setCancelling(false)
    }
  }

  // ── Approve ─────────────────────────────────────────────────────────────────
  const [approving,     setApproving]     = useState(false)
  const [approveError,  setApproveError]  = useState<string | null>(null)

  async function handleApprove() {
    if (approving || !token) return
    setApproving(true)
    setApproveError(null)
    try {
      const res  = await fetch(`/api/organizer/registrations/${reg.id}/approve`, {
        method:  'POST',
        headers: { Authorization: `Bearer ${token}` },
      })
      const body = await res.json() as ApproveRegistrationResponse
      if (body.success) {
        setLocalStatus('confirmed')
        onUpdate({ status: 'confirmed' })
      } else {
        setApproveError(body.error ?? 'Failed to approve registration.')
      }
    } catch {
      setApproveError('Network error. Please try again.')
    } finally {
      setApproving(false)
    }
  }

  // ── Reject ──────────────────────────────────────────────────────────────────
  const [confirmReject, setConfirmReject] = useState(false)
  const [rejecting,     setRejecting]     = useState(false)
  const [rejectError,   setRejectError]   = useState<string | null>(null)

  async function handleReject() {
    if (rejecting || !token) return
    setRejecting(true)
    setRejectError(null)
    try {
      const res  = await fetch(`/api/organizer/registrations/${reg.id}/reject`, {
        method:  'POST',
        headers: { Authorization: `Bearer ${token}` },
      })
      const body = await res.json() as RejectRegistrationResponse
      if (body.success) {
        setLocalStatus('rejected')
        onUpdate({ status: 'rejected' })
        setConfirmReject(false)
      } else {
        setRejectError(body.error ?? 'Failed to reject registration.')
        setConfirmReject(false)
      }
    } catch {
      setRejectError('Network error. Please try again.')
      setConfirmReject(false)
    } finally {
      setRejecting(false)
    }
  }

  // ── Restore ─────────────────────────────────────────────────────────────────
  const [restoring,    setRestoring]    = useState(false)
  const [restoreError, setRestoreError] = useState<string | null>(null)

  async function handleRestore() {
    if (restoring || !token) return
    setRestoring(true)
    setRestoreError(null)
    try {
      const res  = await fetch(`/api/organizer/registrations/${reg.id}/restore`, {
        method:  'POST',
        headers: { Authorization: `Bearer ${token}` },
      })
      const body = await res.json() as RestoreRegistrationResponse
      if (body.success) {
        setLocalStatus('confirmed')
        onUpdate({ status: 'confirmed' })
      } else {
        setRestoreError(body.error ?? 'Failed to restore registration.')
      }
    } catch {
      setRestoreError('Network error. Please try again.')
    } finally {
      setRestoring(false)
    }
  }

  // ── Refund ──────────────────────────────────────────────────────────────────
  // P1 — the organizer REQUESTS a refund (RefundRequestPanel); only a Super Admin can approve it and send it to
  // the gateway. The earlier organizer button called the Super-Admin-only gateway route and always failed.

  // ── Audit history ────────────────────────────────────────────────────────────
  const [auditOpen,    setAuditOpen]    = useState(false)
  const [auditLoading, setAuditLoading] = useState(false)
  const [auditEntries, setAuditEntries] = useState<SerializedAuditEntry[] | null>(null)
  const [auditError,   setAuditError]   = useState<string | null>(null)

  async function loadAuditLog() {
    if (auditLoading) return
    setAuditLoading(true)
    setAuditError(null)
    try {
      const res  = await fetch(`/api/organizer/registrations/${reg.id}/audit`, {
        headers: { Authorization: `Bearer ${token}` },
      })
      const body = await res.json() as AuditLogResponse | { error: string }
      if ('error' in body) {
        setAuditError(body.error)
      } else {
        setAuditEntries(body.entries)
      }
    } catch {
      setAuditError('Network error. Please try again.')
    } finally {
      setAuditLoading(false)
    }
  }

  function toggleAudit() {
    const next = !auditOpen
    setAuditOpen(next)
    if (next && auditEntries === null) {
      void loadAuditLog()
    }
  }

  // ─── Render ───────────────────────────────────────────────────────────────

  return (
    <>
      {/* Backdrop */}
      <div className="fixed inset-0 z-40 bg-black/40" onClick={onClose} aria-hidden />

      {/* Panel */}
      <div
        ref={drawerRef}
        onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); onClose() } }}
        className="fixed inset-y-0 right-0 z-50 flex w-full max-w-md flex-col border-l border-border bg-background shadow-2xl"
        role="dialog"
        aria-modal
        aria-label="Registration details"
      >
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between border-b border-border px-5 py-4">
          <div>
            <p className="text-[15px] font-bold text-foreground">{reg.attendee.name}</p>
            <p className="text-[13px] text-muted-foreground">{reg.attendee.email}</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="flex size-8 items-center justify-center rounded-lg text-muted-foreground hover:bg-muted/60"
            aria-label="Close"
          >
            <X className="size-4" aria-hidden />
          </button>
        </div>

        {/* Scrollable body */}
        <div className="flex-1 overflow-y-auto px-5 py-5">
          <div className="flex flex-col gap-5">

            {/* ══ OPERATIONAL IDENTITY ══════════════════════════════════════════
                RD-EVENT-21 · the three credentials a participant carries, together,
                first, and never merged:

                  Registration Ticket  the CHECK-IN credential (what the QR encodes)
                  <configured label>   the PRINTED number the person wears
                  <tag label>          the physical TIMING DEVICE

                They used to be scattered — ticket code here, identifier and tag in a
                collapsed panel BELOW the Cancel Registration button — so answering
                "which number is this person wearing?" meant scrolling past a
                destructive control. Each credential keeps its own label and its own
                typographic weight precisely so an organizer cannot read one as
                another. */}
            <div className="overflow-hidden rounded-xl border border-border bg-card">
              <p className="border-b border-border/60 bg-muted/[0.03] px-4 py-2 text-[12px] font-semibold uppercase tracking-wider text-muted-foreground">
                Operational Identity
              </p>

              <div className="flex items-center gap-3 px-4 py-3">
                <Ticket className="size-4 shrink-0 text-muted-foreground/60" aria-hidden />
                <div className="min-w-0">
                  <p className="text-[12px] font-semibold uppercase tracking-wider text-muted-foreground">Registration Ticket</p>
                  <p className="mt-0.5 font-mono text-[18px] font-bold tracking-[0.1em] text-foreground">{reg.ticketCode}</p>
                  <p className="text-fs-2xs text-muted-foreground">Used for check-in</p>
                </div>
              </div>

              {/* Shown whenever the event issues identifiers, or this person already
                  holds one — an unassigned participant at an event that issues them is
                  a fact worth stating, not a row to hide. */}
              {(identity?.identifierEnabled || identValue) && (
                <div className="flex items-center gap-3 border-t border-border/60 px-4 py-3">
                  <IdCard className="size-4 shrink-0 text-muted-foreground/60" aria-hidden />
                  <div className="min-w-0">
                    <p className="text-[12px] font-semibold uppercase tracking-wider text-muted-foreground">{identLabel}</p>
                    {identValue
                      ? <p className="mt-0.5 font-mono text-[18px] font-bold tabular-nums text-foreground">{identValue}</p>
                      : <p className="mt-0.5 text-[13px] font-medium text-muted-foreground">{IDENTIFIER_UNASSIGNED}</p>}
                    <p className="text-fs-2xs text-muted-foreground">Printed number · {reg.passName}</p>
                  </div>
                </div>
              )}

              {timingTag && (
                <div className="flex items-center gap-3 border-t border-border/60 px-4 py-3">
                  <Radio className="size-4 shrink-0 text-muted-foreground/60" aria-hidden />
                  <div className="min-w-0">
                    <p className="text-[12px] font-semibold uppercase tracking-wider text-muted-foreground">{tagLabel}</p>
                    <p className="mt-0.5 break-all font-mono text-[15px] font-semibold text-foreground">{timingTag}</p>
                    <p className="text-fs-2xs text-muted-foreground">Timing device · organizer only</p>
                  </div>
                </div>
              )}
            </div>

            {/* Status row */}
            <div className="grid grid-cols-2 gap-3">
              <div className="rounded-xl border border-border bg-card p-3">
                <p className="mb-1 text-[12px] font-semibold uppercase tracking-wider text-muted-foreground">
                  Status
                </p>
                <span className={`inline-flex rounded-full px-2.5 py-0.5 text-[12px] font-semibold ${sm.cls}`}>
                  {sm.label}
                </span>
              </div>
              <div className="rounded-xl border border-border bg-card p-3">
                <p className="mb-1 text-[12px] font-semibold uppercase tracking-wider text-muted-foreground">
                  Payment
                </p>
                <span className="text-[13px] font-medium capitalize text-foreground">
                  {reg.paymentStatus.replace('_', ' ')}
                </span>
              </div>
            </div>

            {/* Core metadata */}
            <div className="overflow-hidden rounded-xl border border-border bg-card">
              {[
                { icon: Tag,      label: 'Pass',       value: reg.passName },
                { icon: Mail,     label: 'Email',      value: reg.attendee.email },
                { icon: Phone,    label: 'Phone',      value: reg.attendee.phone || '—' },
                { icon: Calendar, label: 'Registered', value: fmtDate(reg.registeredAt) },
                { icon: Ticket,   label: 'Amount',     value: fmtINR(reg.amount) },
              ].map(({ icon: Icon, label, value }) => (
                <div key={label} className="flex items-start gap-3 border-b border-border/40 px-4 py-3 last:border-0">
                  <Icon className="mt-0.5 size-4 shrink-0 text-muted-foreground/60" aria-hidden />
                  <div className="min-w-0">
                    <p className="text-[12px] font-semibold uppercase tracking-wider text-muted-foreground">
                      {label}
                    </p>
                    <p className="mt-0.5 truncate text-[13px] font-medium text-foreground">{value}</p>
                  </div>
                </div>
              ))}
            </div>

            {/*
              COUPON — its own section, ABOVE payment, and deliberately outside the
              `hasPaymentRecord` gate below.
              THE BUG THIS FIXES: a coupon that takes a registration to ₹0 leaves amount=0 and
              no paymentId, so `hasPaymentRecord` was false and the entire block — code,
              original amount, discount — collapsed into "No payment required", in exactly the
              case the organizer most needs to see it. Coupon facts are not payment facts.
              Every value is the one STORED at registration time; the coupon document is never
              read, so a coupon edited later cannot rewrite an old registration's history.
            */}
            {pricing.hasCoupon && (
              <div>
                <p className="mb-2 flex items-center gap-1.5 text-[12px] font-semibold uppercase tracking-wider text-muted-foreground">
                  <Tag className="size-3.5" aria-hidden /> Coupon Applied
                </p>
                <div className="overflow-hidden rounded-xl border border-primary/30 bg-primary/[0.04]">
                  {pricing.couponCode && (
                    <div className="flex items-start gap-3 border-b border-border/40 px-4 py-3">
                      <div className="min-w-0">
                        <p className="text-[12px] font-semibold uppercase tracking-wider text-muted-foreground">Code</p>
                        <p className="mt-0.5 font-mono text-[15px] font-bold text-primary">{pricing.couponCode}</p>
                      </div>
                    </div>
                  )}
                  <PayRow label="Discount" value={`− ${formatPaise(pricing.discountPaise)}`} />
                  <PayRow label="Original" value={formatPaise(pricing.originalPaise)} />
                  <PayRow label="Final"    value={formatPaise(pricing.finalPaise)} />
                </div>
              </div>
            )}

            {/*
              PAYMENT — this data was ALREADY on the client (the list API spreads the whole
              document); it was simply never declared on the type and so never rendered.
              It lives here rather than in the table because reconciliation is a
              one-registration task and the table is already dense on mobile.
            */}
            <div>
              <p className="mb-2 flex items-center gap-1.5 text-[12px] font-semibold uppercase tracking-wider text-muted-foreground">
                <CreditCard className="size-3.5" aria-hidden /> Payment
              </p>
              <div className="overflow-hidden rounded-xl border border-border bg-card">
                {hasPaymentRecord(reg) ? (
                  <>
                    <PayRow label="Payment Status" value={reg.paymentStatus.replace(/_/g, ' ')} />
                    <PayRow label="Amount" value={fmtINR(reg.amount)} />
                    {/* Only shown when a discount actually applied — an "Original" equal to
                        the amount, or a ₹0 discount, is noise that implies a coupon existed. */}
                    {typeof reg.originalAmount === 'number' && reg.originalAmount !== reg.amount && (
                      <PayRow label="Original Amount" value={fmtINR(reg.originalAmount)} />
                    )}
                    {typeof reg.discountAmount === 'number' && reg.discountAmount > 0 && (
                      <PayRow label="Discount" value={`− ${fmtINR(reg.discountAmount)}`} />
                    )}
                    {reg.couponCode   && <PayRow label="Coupon Code" value={reg.couponCode} />}
                    {reg.paymentMethod && <PayRow label="Payment Method" value={reg.paymentMethod} />}
                    {reg.referenceNumber && <PayRow label="Reference" value={reg.referenceNumber} />}
                    {/* Provider-neutral labels: these ids belong to whichever gateway took
                        the money, and a Cashfree id under a "Razorpay" heading is wrong.
                        The order id is RESOLVED, so a registration that stores it in the
                        new field still shows one. */}
                    {reg.paymentId && <IdRow label="Payment ID" value={reg.paymentId} />}
                    {resolveRegistrationOrderId(reg) &&
                      <IdRow label="Payment Order ID" value={resolveRegistrationOrderId(reg)!} />}
                    {(reg.paymentStatus === 'refunded' || reg.paymentStatus === 'refund_pending' || reg.refundId || totalRefundedPaise(reg) > 0) && (
                      <>
                        <PayRow
                          label="Refund Status"
                          value={refundLabel(reg) ?? 'Refund issued'}
                        />
                        {/* P1-B review — the TOTAL refunded (cumulative across partial refunds), never one installment */}
                        {totalRefundedPaise(reg) > 0 && <PayRow label="Refund Amount" value={fmtINR(totalRefundedPaise(reg))} />}
                        {reg.refundId   && <IdRow label="Refund ID" value={reg.refundId} />}
                        {reg.refundedAt && <PayRow label="Refunded At" value={fmtDate(reg.refundedAt as string)} />}
                      </>
                    )}
                  </>
                ) : (
                  // A free registration has no gateway record, so payment rows would imply a
                  // ₹0 transaction that never happened. But "No payment required" alone hid
                  // WHY it was free — the organizer could not tell a coupon-funded ₹0 from a
                  // genuinely free event. The reason is now stated explicitly, and the coupon
                  // section above carries the numbers.
                  <div className="px-4 py-3">
                    <p className="text-[13px] font-medium text-foreground">
                      {pricing.kind === 'free_by_coupon' ? 'Free after coupon' : 'Free registration'}
                    </p>
                    <p className="mt-0.5 text-[12px] text-muted-foreground">
                      {pricing.kind === 'free_by_coupon'
                        ? `${formatPaise(pricing.originalPaise)} covered by ${pricing.couponCode ?? 'a coupon'} — no payment was required.`
                        : 'This registration was free; no payment was required.'}
                    </p>
                  </div>
                )}
              </div>
            </div>

            {/* Form responses */}
            {formResponses && Object.keys(formResponses).length > 0 && (
              <div>
                <p className="mb-2 text-[12px] font-semibold uppercase tracking-wider text-muted-foreground">
                  Form Responses
                </p>
                <div className="overflow-hidden rounded-xl border border-border bg-card">
                  {Object.entries(formResponses).map(([id, value]) => (
                    <div key={id} className="border-b border-border/40 px-4 py-3 last:border-0">
                      <p className="text-[13px] font-medium text-muted-foreground">
                        {fieldLabels[id] ?? id}
                      </p>
                      <p className="mt-0.5 text-[13px] text-foreground">
                        {value == null || value === ''
                          ? <span className="italic text-muted-foreground/50">—</span>
                          : String(value)}
                      </p>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* RD-REG-DOCS-01 — participant documents (secure, audited download). Nothing renders without any. */}
            <RegistrationDocumentsPanel registrationId={reg.id} documents={reg.documents} token={token} />

            {/* Team Registration 2.0 · Phase 4 — the booking's individual members. Renders nothing for an individual
                booking, a team booking not yet migrated, or while the feature is off. */}
            <TeamRosterPanel eventId={eventId} registrationId={reg.id} memberModel={(reg as { memberModel?: unknown }).memberModel} token={token} />

            {/* ── Participant 360° — cross-domain orchestration (Phase H.4.4) ── */}
            <ParticipantWorkspace360
              reg={reg}
              eventId={eventId}
              token={token}
              identifierLabel={identLabel}
              tagLabel={tagLabel}
              timingTag={timingTag}
              identifierValue={identValue}
              assignmentBlockedBy={identBlocked}
              allowedText={allowed.text} allowedRanges={allowed.ranges}
              // RD-EVENT-21 · BOTH mirrors move together. Patching only `bibNumber`
              // left `identifier.value` holding the released number, and since the
              // canonical mirror wins the precedence, the table went on showing an
              // identifier the panel had just cleared.
              onIdentifierChange={(v) => { setIdentValue(v); onUpdate(identifierPatch(reg, v)) }}
            />

            {/* ── Audit history ── */}
            <div className="overflow-hidden rounded-xl border border-border bg-card">
              <button
                type="button"
                onClick={toggleAudit}
                className="flex w-full items-center justify-between px-4 py-3 text-left hover:bg-muted/30"
              >
                <div className="flex items-center gap-2">
                  <History className="size-4 text-muted-foreground" aria-hidden />
                  <p className="text-[14px] font-semibold text-foreground">Audit History</p>
                  {auditEntries !== null && (
                    <span className="rounded-full bg-muted px-1.5 py-0.5 text-[12px] font-semibold text-muted-foreground">
                      {auditEntries.length}
                    </span>
                  )}
                </div>
                {auditOpen
                  ? <ChevronUp className="size-4 text-muted-foreground" aria-hidden />
                  : <ChevronDown className="size-4 text-muted-foreground" aria-hidden />
                }
              </button>

              {auditOpen && (
                <div className="border-t border-border">
                  {auditLoading && (
                    <div className="flex items-center justify-center gap-2 py-6">
                      <Loader2 className="size-4 animate-spin text-muted-foreground" aria-hidden />
                      <p className="text-[13px] text-muted-foreground">Loading history…</p>
                    </div>
                  )}
                  {auditError && (
                    <div className="flex items-center justify-between px-4 py-3">
                      <p className="text-[13px] text-red-600">{auditError}</p>
                      <button
                        type="button"
                        onClick={loadAuditLog}
                        className="inline-flex min-h-11 items-center rounded-control px-1 text-fs-xs font-medium text-[color:var(--primary-text)] transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 sm:min-h-9"
                      >
                        Retry
                      </button>
                    </div>
                  )}
                  {!auditLoading && !auditError && auditEntries !== null && (
                    auditEntries.length === 0 ? (
                      <p className="px-4 py-4 text-[13px] italic text-muted-foreground/60">
                        No audit entries yet.
                      </p>
                    ) : (
                      <div className="divide-y divide-border/40">
                        {auditEntries.map(entry => (
                          <div key={entry.id} className="px-4 py-3">
                            <div className="flex items-start justify-between gap-2">
                              <p className={cn(
                                'text-[14px] font-semibold',
                                auditActionColor(entry.action),
                              )}>
                                {auditActionLabel(entry.action)}
                              </p>
                              <p className="shrink-0 text-[13px] text-muted-foreground">
                                {entry.timestamp ? fmtDate(entry.timestamp) : '—'}
                              </p>
                            </div>
                            <p className="mt-0.5 text-[13px] text-muted-foreground">
                              {entry.actorType === 'system'
                                ? 'System'
                                : entry.actorType === 'super_admin'
                                  ? 'RegisterDesk admin'
                                  : `Organizer · ${entry.actor.slice(0, 8)}…`}
                            </p>
                          </div>
                        ))}
                      </div>
                    )
                  )}
                </div>
              )}
            </div>

            {/* ── Actions panel ── */}
            <div className="rounded-xl border border-border bg-card p-4">
              <p className="mb-3 text-[12px] font-semibold uppercase tracking-wider text-muted-foreground">
                Actions
              </p>
              {/* ── Edit attendee details ── */}
              {editing ? (
                <div className="space-y-3 rounded-xl border border-primary/30 bg-primary/[0.03] p-4">
                  <p className="text-[12px] font-semibold uppercase tracking-wider text-muted-foreground">Edit Registration</p>
                  <label className="block">
                    <span className="mb-1 block text-[12px] font-medium text-muted-foreground">Name</span>
                    <input value={eName} onChange={e => setEName(e.target.value)} className={editInputCls} />
                  </label>
                  <label className="block">
                    <span className="mb-1 block text-[12px] font-medium text-muted-foreground">Email</span>
                    <input type="email" value={eEmail} onChange={e => setEEmail(e.target.value)} className={editInputCls} />
                  </label>
                  <label className="block">
                    <span className="mb-1 block text-[12px] font-medium text-muted-foreground">Phone</span>
                    <input value={ePhone} onChange={e => setEPhone(e.target.value)} className={editInputCls} />
                  </label>
                  {responseEntries.map(([k]) => (
                    <label key={k} className="block">
                      <span className="mb-1 block text-[12px] font-medium text-muted-foreground">{fieldLabels[k] ?? k}</span>
                      <input value={eResp[k] ?? ''} onChange={e => setEResp(prev => ({ ...prev, [k]: e.target.value }))} className={editInputCls} />
                    </label>
                  ))}
                  {editError && <p className="text-[13px] text-destructive">{editError}</p>}
                  <div className="flex justify-end gap-2 pt-1">
                    <button type="button" onClick={cancelEdit} disabled={savingEdit}
                      className="rounded-lg border border-border px-3 py-1.5 text-[13px] font-medium text-foreground hover:bg-muted disabled:opacity-60">
                      Cancel
                    </button>
                    <button type="button" onClick={handleSaveEdit} disabled={!editDirty || savingEdit}
                      className="rounded-lg bg-primary px-3 py-1.5 text-[13px] font-semibold text-primary-foreground hover:opacity-90 disabled:opacity-60">
                      {savingEdit ? 'Saving…' : 'Save'}
                    </button>
                  </div>
                </div>
              ) : (
                <button type="button" onClick={() => { resetEdit(); setEditing(true) }}
                  className="flex items-center justify-center gap-2 rounded-xl border border-border px-4 py-2.5 text-[13px] font-semibold text-foreground hover:bg-muted">
                  <Pencil className="size-3.5" aria-hidden /> Edit Registration
                </button>
              )}


              {/* Email row */}
              <div className="mb-3 space-y-2">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <p className="text-[12px] font-medium text-muted-foreground">Ticket Email</p>
                    {(() => {
                      // PL-A9B · P2-2 — the durable delivery state wins over the registration's last-write field
                      const d = delivery?.delivery
                      const label = d === 'sent' ? 'sent' : d === 'pending' || d === 'sending' ? 'sending' : d === 'unconfirmed' ? 'unconfirmed'
                        : d === 'failed' ? 'failed' : d === 'skipped' ? 'not sent' : (delivery?.emailStatus ?? reg.emailStatus ?? null)
                      if (!label) return null
                      return (
                        <span data-testid="ticket-email-status" className={cn(
                          'inline-flex rounded-full px-2 py-0.5 text-[12px] font-semibold',
                          label === 'sent'        && 'bg-emerald-100 text-emerald-700',
                          label === 'failed'      && 'bg-red-100 text-red-600',
                          (label === 'pending' || label === 'sending' || label === 'unconfirmed') && 'bg-amber-100 text-amber-700',
                          label === 'not sent'    && 'bg-muted text-muted-foreground',
                        )}>
                          {label}
                        </span>
                      )
                    })()}
                  </div>
                  {reg.emailSentAt && (
                    <p className="text-[13px] text-muted-foreground">{fmtDate(reg.emailSentAt)}</p>
                  )}
                </div>

                {/* PL-A9B · P2-2 — say what the organizer needs to know, and what to do */}
                {(delivery?.delivery === 'unconfirmed' || delivery?.delivery === 'failed') && localStatus !== 'cancelled' && (
                  <p role="status" data-testid="ticket-email-delivery-note" className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-[12.5px] text-amber-900 dark:border-amber-700/60 dark:bg-amber-950/30 dark:text-amber-200">
                    {delivery.delivery === 'unconfirmed'
                      ? 'Delivery of the ticket email could not be confirmed — it may not have reached the attendee. Use Resend Email to send the ticket again.'
                      : 'The ticket email could not be delivered. Use Resend Email to try again.'}
                  </p>
                )}

                {/* Action buttons grid */}
                <div className="grid grid-cols-2 gap-2">
                  {/* Resend email */}
                  {localStatus !== 'cancelled' && (
                    <button
                      type="button"
                      onClick={handleResendEmail}
                      disabled={emailSending || !token || delivery?.resendCoolingDown === true}
                      title={delivery?.resendCoolingDown ? 'A ticket email was just sent — you can resend again in two minutes.' : undefined}
                      className="flex items-center justify-center gap-1.5 rounded-lg border border-border bg-muted/30 px-3 py-2.5 text-[14px] font-medium text-foreground transition-colors hover:bg-muted/60 disabled:opacity-50"
                    >
                      {emailSending
                        ? <Loader2 className="size-3.5 animate-spin" aria-hidden />
                        : <Send className="size-3.5" aria-hidden />
                      }
                      {emailSending ? 'Sending…' : delivery?.resendCoolingDown ? 'Resent — wait 2 min' : 'Resend Email'}
                    </button>
                  )}

                  {/* Download PDF */}
                  <button
                    type="button"
                    onClick={handleDownloadPdf}
                    disabled={pdfLoading || !token}
                    className="flex items-center justify-center gap-1.5 rounded-lg border border-border bg-muted/30 px-3 py-2.5 text-[14px] font-medium text-foreground transition-colors hover:bg-muted/60 disabled:opacity-50"
                  >
                    {pdfLoading
                      ? <Loader2 className="size-3.5 animate-spin" aria-hidden />
                      : <FileDown className="size-3.5" aria-hidden />
                    }
                    {pdfLoading ? 'Generating…' : 'Download PDF'}
                  </button>
                </div>

                {/* Receipt download (paid only) */}
                {showReceipt && (
                  <button
                    type="button"
                    onClick={handleDownloadReceipt}
                    disabled={receiptLoading || !token}
                    className="col-span-2 flex items-center justify-center gap-1.5 rounded-lg border border-border bg-muted/30 px-3 py-2.5 text-[14px] font-medium text-foreground transition-colors hover:bg-muted/60 disabled:opacity-50"
                  >
                    {receiptLoading
                      ? <Loader2 className="size-3.5 animate-spin" aria-hidden />
                      : <FileDown className="size-3.5" aria-hidden />
                    }
                    {receiptLoading ? 'Generating…' : 'Download Receipt'}
                  </button>
                )}

                {/* Email / PDF / Receipt feedback */}
                {emailFeedback && (
                  <p className={cn(
                    'text-center text-[12px] font-medium',
                    emailFeedback.ok ? 'text-emerald-600' : 'text-red-600',
                  )}>
                    {emailFeedback.msg}
                  </p>
                )}
                {pdfError && (
                  <p className="text-center text-[12px] font-medium text-red-600">{pdfError}</p>
                )}
                {receiptError && (
                  <p className="text-center text-[12px] font-medium text-red-600">{receiptError}</p>
                )}
              </div>

              {/* Pending approval actions */}
              {localStatus === 'pending' && (
                <div className="border-t border-border/50 pt-3">
                  <p className="mb-2 text-[12px] font-semibold uppercase tracking-wider text-amber-600">
                    Pending Approval
                  </p>
                  <div className="flex flex-col gap-2">
                    <button
                      type="button"
                      onClick={() => void handleApprove()}
                      disabled={approving || !token}
                      className="flex w-full items-center justify-center gap-2 rounded-lg border border-emerald-300 bg-emerald-50 px-3 py-2.5 text-[14px] font-semibold text-emerald-700 transition-colors hover:bg-emerald-100 disabled:opacity-50"
                    >
                      {approving
                        ? <Loader2 className="size-3.5 animate-spin" aria-hidden />
                        : <CheckCircle className="size-3.5" aria-hidden />
                      }
                      {approving ? 'Approving…' : 'Approve Registration'}
                    </button>
                    {approveError && (
                      <p className="text-center text-[12px] font-medium text-red-600">{approveError}</p>
                    )}
                    <button
                      type="button"
                      onClick={() => { setRejectError(null); setConfirmReject(true) }}
                      disabled={rejecting || !token}
                      className="flex w-full items-center justify-center gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2.5 text-[14px] font-semibold text-rose-700 transition-colors hover:bg-rose-100 disabled:opacity-50"
                    >
                      <XCircle className="size-3.5" aria-hidden />
                      Reject Registration
                    </button>
                    {rejectError && (
                      <p className="text-center text-[12px] font-medium text-red-600">{rejectError}</p>
                    )}
                  </div>
                </div>
              )}

              {/* Rejected badge */}
              {localStatus === 'rejected' && (
                <div className="border-t border-border/50 pt-3">
                  <div className="flex items-center justify-center gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2.5">
                    <XCircle className="size-3.5 text-rose-600" aria-hidden />
                    <span className="text-[14px] font-semibold text-rose-700">Registration Rejected</span>
                  </div>
                </div>
              )}

              {/* Check-In status */}
              <div className="border-t border-border/50 pt-3">
                <p className="mb-2 text-[12px] font-semibold uppercase tracking-wider text-muted-foreground">
                  Check-In
                </p>
                {localCheckedIn ? (
                  <div className="space-y-2">
                    <div className="text-[13px]">
                      <span className={cn('font-semibold', accent('verify').fg)}>✓ Checked in</span>
                      {reg.checkedInAt && (
                        <span className="ml-2 text-muted-foreground">{fmtDate(reg.checkedInAt)}</span>
                      )}
                      {reg.checkedInSource && (
                        <span className="ml-2 capitalize text-muted-foreground/60">
                          via {reg.checkedInSource}
                        </span>
                      )}
                    </div>
                    <button
                      type="button"
                      onClick={() => { setUndoError(null); setConfirmUndo(true) }}
                      disabled={undoing || !token}
                      className="flex w-full items-center justify-center gap-2 rounded-lg border border-sky-200 bg-sky-50 px-3 py-2 text-[14px] font-semibold text-sky-700 hover:bg-sky-100 disabled:opacity-50"
                    >
                      {undoing
                        ? <Loader2 className="size-3.5 animate-spin" aria-hidden />
                        : <Undo2 className="size-3.5" aria-hidden />
                      }
                      {undoing ? 'Undoing…' : 'Undo Check-In'}
                    </button>
                    {undoError && (
                      <p className="text-center text-[12px] font-medium text-red-600">{undoError}</p>
                    )}
                  </div>
                ) : (
                  <p className="text-[13px] text-muted-foreground/60">Not yet checked in</p>
                )}
              </div>

              {/* Restore button (only for cancelled) */}
              {localStatus === 'cancelled' && (
                <div className="border-t border-border/50 pt-3">
                  <button
                    type="button"
                    onClick={handleRestore}
                    disabled={restoring || !token}
                    className="flex w-full items-center justify-center gap-2 rounded-lg border border-emerald-300 bg-emerald-50 px-3 py-2.5 text-[14px] font-semibold text-emerald-700 transition-colors hover:bg-emerald-100 disabled:opacity-50"
                  >
                    {restoring
                      ? <Loader2 className="size-3.5 animate-spin" aria-hidden />
                      : <Undo2 className="size-3.5" aria-hidden />
                    }
                    {restoring ? 'Restoring…' : 'Restore Registration'}
                  </button>
                  {restoreError && (
                    <p className="mt-1.5 text-center text-[12px] font-medium text-red-600">{restoreError}</p>
                  )}
                </div>
              )}

              {/* P1 — Request Refund: amounts, eligibility and request history come from the server. A cancelled
                  paid registration can be requested too (the attendee is still owed their money). */}
              {hasPaymentRecord({ amount: reg.amount, paymentStatus: localPaymentStatus, paymentId: reg.paymentId }) && token && (
                <RefundRequestPanel registrationId={reg.id} token={token} />
              )}

              {/* Refunded badge (read-only once processed) */}
              {localPaymentStatus === 'refunded' && (
                <div className="border-t border-border/50 pt-3">
                  <div className="flex items-center justify-center gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2.5">
                    <RotateCw className="size-3.5 text-amber-600" aria-hidden />
                    <span className="text-[14px] font-semibold text-amber-700">Refund Issued</span>
                  </div>
                </div>
              )}

            </div>

            {/* ══ DANGER ZONE ═══════════════════════════════════════════════════
                RD-EVENT-21 · structurally last, and no longer a footnote inside the
                actions card. It was nested among Resend Email and Download PDF — one
                more button in a column of buttons — while the identifier and the timing
                tag sat BELOW it. Operational information now comes first, and the only
                irreversible control on this screen stands alone at the end, behind its
                own border, in the destructive token rather than a raw palette red. */}
            {localStatus !== 'cancelled' && localStatus !== 'rejected' && localStatus !== 'pending' && (
              <div className="rounded-xl border border-destructive/30 bg-destructive/[0.03] p-4">
                <p className="mb-1 text-[12px] font-semibold uppercase tracking-wider text-destructive">
                  Danger Zone
                </p>
                <p className="mb-3 text-fs-2xs text-muted-foreground">
                  Cancelling releases this person&apos;s place, and any identifier they hold.
                </p>
                <button
                  type="button"
                  onClick={() => { setCancelError(null); setConfirmCancel(true) }}
                  disabled={cancelling || !token}
                  className="flex min-h-11 w-full items-center justify-center gap-2 rounded-control border border-destructive/40 bg-background px-3 py-2.5 text-[14px] font-semibold text-destructive transition-colors hover:bg-destructive/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-destructive/40 disabled:opacity-50"
                >
                  <BanIcon className="size-3.5" aria-hidden />
                  Cancel Registration
                </button>
                {cancelError && (
                  <p className="mt-1.5 text-center text-[12px] font-medium text-destructive">{cancelError}</p>
                )}
              </div>
            )}

            {/* Internal ID */}
            <p className="text-center font-mono text-fs-2xs text-muted-foreground">
              ID: {reg.id}
            </p>
          </div>
        </div>
      </div>

      {/* Cancel confirmation dialog (rendered above drawer) */}
      {confirmCancel && (
        <ConfirmDialog
          title="Cancel this registration?"
          body={
            <>
              <p>
                This will cancel <strong>{reg.attendee.name}</strong>&apos;s registration
                ({reg.passName}).
              </p>
              <ul className="mt-2 space-y-1 text-[12px]">
                <li>• Ticket becomes invalid — attendee cannot check in.</li>
                <li>• Pass capacity is restored immediately.</li>
                <li>• Attendee will <em>not</em> be notified automatically.</li>
              </ul>
            </>
          }
          confirmLabel="Yes, Cancel Registration"
          confirmCls="bg-red-600 hover:bg-red-700"
          onConfirm={handleCancel}
          onCancel={() => setConfirmCancel(false)}
          loading={cancelling}
        />
      )}

      {/* Undo check-in confirmation dialog */}
      {confirmUndo && (
        <ConfirmDialog
          title="Undo check-in?"
          body={
            <>
              <p>
                This will mark <strong>{reg.attendee.name}</strong> as not checked in.
                The attendance counter will be decremented.
              </p>
              <ul className="mt-2 space-y-1 text-[12px]">
                <li>• The attendee can be checked in again.</li>
                <li>• This action is recorded in the audit log.</li>
              </ul>
            </>
          }
          confirmLabel="Yes, Undo Check-In"
          confirmCls="bg-sky-600 hover:bg-sky-700"
          cancelLabel="Keep Check-In"
          onConfirm={handleUndoCheckIn}
          onCancel={() => setConfirmUndo(false)}
          loading={undoing}
        />
      )}

      {/* Reject confirmation dialog */}
      {confirmReject && (
        <ConfirmDialog
          title="Reject this registration?"
          body={
            <>
              <p>
                This will reject <strong>{reg.attendee.name}</strong>&apos;s registration
                ({reg.passName}).
              </p>
              <ul className="mt-2 space-y-1 text-[12px]">
                <li>• Status will change to Rejected.</li>
                <li>• The attendee will not receive an automatic notification.</li>
                {reg.paymentStatus === 'paid' && (
                  <li>• This registration was paid. Refunds must be handled separately.</li>
                )}
              </ul>
            </>
          }
          confirmLabel="Yes, Reject Registration"
          confirmCls="bg-rose-600 hover:bg-rose-700"
          cancelLabel="Keep Pending"
          onConfirm={handleReject}
          onCancel={() => setConfirmReject(false)}
          loading={rejecting}
        />
      )}
    </>
  )
}

// ─── Main Component ───────────────────────────────────────────────────────────

export function RegistrationsClient({ eventId }: { eventId: string }) {
  const searchParams = useSearchParams()
  const { user, getToken } = useAuth()

  // ── Core state ────────────────────────────────────────────────────────────
  const [data,          setData]          = useState<RegistrationsApiResponse | null>(null)
  const [loading,       setLoading]       = useState(true)
  const [pageLoading,   setPageLoading]   = useState(false)
  const [error,         setError]         = useState<string | null>(null)
  const [authToken,     setAuthToken]     = useState('')

  // ── Filters ───────────────────────────────────────────────────────────────
  const [search,          setSearch]          = useState('')
  const [passFilter,      setPassFilter]      = useState('')
  const [statusFilter,    setStatusFilter]    = useState(() => searchParams.get('status') ?? '')
  const [checkinFilter,   setCheckinFilter]   = useState('')
  const [paymentFilter,   setPaymentFilter]   = useState('')
  const [couponFilter,    setCouponFilter]    = useState('')
  // The event's REAL configured coupon codes. Fetched ONCE on mount from the existing
  // authorized coupons endpoint — one bounded read, never per row and never per page.
  const [couponCodes,     setCouponCodes]     = useState<string[]>([])
  // RD-EVENT-21 · the event's identity VOCABULARY — what this event calls its
  // identifier, and whether it maps timing tags at all. `null` means "not known
  // yet, or could not be read", which is deliberately NOT the same as "disabled":
  // see identifierColumnMode.
  const [identity,        setIdentity]        = useState<EventIdentity | null>(null)
  const [dateFrom,        setDateFrom]        = useState('')
  const [dateTo,          setDateTo]          = useState('')
  const [debouncedSearch, setDebouncedSearch] = useState('')

  // ── Sort ──────────────────────────────────────────────────────────────────
  const [sortKey, setSortKey] = useState<SortKey>('registeredAt')
  const [sortDir, setSortDir] = useState<SortDir>('desc')

  // ── Drawer ────────────────────────────────────────────────────────────────
  const [selected, setSelected] = useState<SerializedRegistration | null>(null)

  // ── Import Participants drawer (RM-2.1) ─────────────────────────────────────
  const [importOpen, setImportOpen] = useState(false)

  // ── Pagination ────────────────────────────────────────────────────────────
  const [pageSize,    setPageSize]    = useState<25 | 50 | 100>(50)
  const [cursorStack, setCursorStack] = useState<string[]>([])
  const [nextCursor,  setNextCursor]  = useState<string | null>(null)
  const [hasMore,     setHasMore]     = useState(false)
  const [totalCount,  setTotalCount]  = useState(0)
  const [isAllMode,   setIsAllMode]   = useState(false)
  /**
   * RD-EVENT-12 · What the SERVER did with the query.
   *
   * A free-text search is a bounded scan — Firestore has no substring index and this
   * schema has no normalized name field to build one on. When that scan hits its
   * ceiling the operator must be TOLD, not handed a partial answer that looks complete.
   */
  const [searchInfo,  setSearchInfo]  = useState<RegistrationsApiResponse['search'] | null>(null)

  // ── Bulk selection ─────────────────────────────────────────────────────────
  const [selectedIds,  setSelectedIds]  = useState<Set<string>>(new Set())
  const [bulkLoading,  setBulkLoading]  = useState<string | null>(null)
  const [bulkFeedback, setBulkFeedback] = useState<string | null>(null)
  // OE-1 — background bulk check-in/restore job (progress dialog).
  const [bulkJob,      setBulkJob]      = useState<SerializedBulkJob | null>(null)
  const bulkRunning = useRef(false)

  const searchRef        = useRef<HTMLInputElement>(null)
  const authTokenRef     = useRef('')
  const isFirstFilterRun = useRef(true)

  // eslint-disable-next-line react-hooks/refs -- keep the ref in sync with the latest token
  authTokenRef.current = authToken

  // ── Fetch ─────────────────────────────────────────────────────────────────

  // RD-ORGANIZER-01 P0-2/P0-3: the STRUCTURED server-side filters, shared by the list
  // fetch and the streaming CSV export so both cover exactly the same filtered set.
  // ('not checked in' + free-text name are client refinements — see the fetch effect.)
  function serverFilterParams(): URLSearchParams {
    const p = new URLSearchParams()
    if (statusFilter)  p.set('status',  statusFilter)
    if (paymentFilter) p.set('payment', paymentFilter)
    if (passFilter)    p.set('passId',  passFilter)
    if (checkinFilter === 'checked_in')     p.set('checkin', 'yes')
    else if (checkinFilter === 'not_checked_in') p.set('checkin', 'no')
    if (couponFilter)  p.set('coupon',  couponFilter)
    if (dateFrom) p.set('from', dateFrom)
    if (dateTo)   p.set('to',   dateTo)
    return p
  }

  async function doFetch(opts: { cursor?: string | null; allMode?: boolean; limit?: number } = {}) {
    const token = authTokenRef.current
    if (!token) return
    const { cursor = null, allMode = false, limit = pageSize } = opts
    setPageLoading(true)
    setSelectedIds(new Set())
    try {
      const p = serverFilterParams()
      const qTrim = debouncedSearch.trim()
      if (qTrim) p.set('q', qTrim)                       // exact email/ticket resolved server-side
      if (sortKey === 'registeredAt') p.set('dir', sortDir)   // server-side sort on the indexed field
      if (allMode) { p.set('all', 'true') }
      else         { p.set('limit', String(limit)); if (cursor) p.set('cursor', cursor) }
      const res = await fetch(`/api/organizer/events/${eventId}/registrations?${p}`, {
        headers: { Authorization: `Bearer ${token}` },
      })
      // RD-EVENT-12 · Normalised to a CODE at the boundary. The server's own message
      // used to be thrown and then rendered verbatim, so a Firestore string could reach
      // the organizer's screen. The code only ever selects fixed copy.
      if (!res.ok) {
        throw new Error(
          res.status === 403 ? 'forbidden'
          : res.status === 404 ? 'not-found'
          : 'unavailable',
        )
      }
      const json = await res.json() as RegistrationsApiResponse
      setData(json)
      setNextCursor(json.nextCursor)
      setHasMore(json.hasMore)
      setTotalCount(json.totalCount)
      setIsAllMode(allMode)
      setSearchInfo(json.search ?? null)
    } catch (e) {
      const code = e instanceof Error ? e.message : ''
      setError(KNOWN_LOAD_ERRORS.has(code) ? code : 'unavailable')
    } finally {
      setLoading(false)
      setPageLoading(false)
    }
  }

  // ── Auth + initial load ────────────────────────────────────────────────────

  useEffect(() => {
    if (user === undefined) return
    let cancelled = false
    const run = async () => {
      if (!user) {
        setError('You must be signed in to view registrations.')
        setLoading(false)
        return
      }
      try {
        const token = await getToken()
        if (cancelled || !token) return
        setAuthToken(token)
        authTokenRef.current = token
        await doFetch({ allMode: false, limit: 50 })
      } catch (e) {
        if (!cancelled) {
          setError(e instanceof Error ? e.message : 'Failed to load registrations')
          setLoading(false)
        }
      }
    }
    run()
    return () => { cancelled = true }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user, getToken, eventId])

  // ── Search debounce ────────────────────────────────────────────────────────

  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(search), search ? 300 : 0)
    return () => clearTimeout(t)
  }, [search])

  // ── Filter-change re-fetch ─────────────────────────────────────────────────
  // RD-ORGANIZER-01 P0-2: structured filters + exact search + sort now run SERVER-SIDE with
  // cursor pagination over the WHOLE matching set (no 2000-row ceiling). Only two predicates
  // Firestore cannot express keep the bounded-window load for client refinement: a free-text
  // NAME query (no substring search) and 'not checked in' (the field is absent on
  // never-checked-in docs). Skips the initial mount.

  useEffect(() => {
    if (isFirstFilterRun.current) { isFirstFilterRun.current = false; return }
    if (!authTokenRef.current) return
    setCursorStack([])
    // RD-EVENT-12 · EVERY predicate is server-side now — search included — so no filter
    // combination needs `all=true` any more. That path loaded up to 2,000 unprojected
    // registrations into the browser per search, and was silently incomplete above the
    // 2,000 ceiling: on a 20,000-person event the search could not see most of the event.
    doFetch({ allMode: false, limit: pageSize })
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [debouncedSearch, passFilter, statusFilter, checkinFilter, paymentFilter, couponFilter, dateFrom, dateTo, sortKey, sortDir])

  // ── Coupon codes for the filter ───────────────────────────────────────────
  // ONE bounded read of the event's own coupons, on mount. Deliberately not per page and
  // never per row: the dropdown must show the organizer's REAL configured coupons, and
  // deriving them from the loaded registrations would only ever show the codes on the
  // current page. A failure leaves the list empty, which hides the filter rather than
  // showing a broken one.
  useEffect(() => {
    if (!authToken) return
    let live = true
    fetch(`/api/organizer/events/${eventId}/coupons`, { headers: { Authorization: `Bearer ${authToken}` } })
      .then(r => (r.ok ? r.json() as Promise<{ coupons?: { code?: string }[] }> : { coupons: [] }))
      .then(body => {
        if (!live) return
        const codes = (body.coupons ?? [])
          .map(c => (typeof c.code === 'string' ? c.code.trim() : ''))
          .filter(Boolean)
        setCouponCodes([...new Set(codes)].sort())
      })
      .catch(() => { /* filter simply stays hidden */ })
    return () => { live = false }
  }, [authToken, eventId])

  // ── The event's identity vocabulary ───────────────────────────────────────
  // RD-EVENT-21 · ONE request, on mount, to the EXISTING config endpoint — the same
  // shape and cadence as the coupon read above. Deliberately not folded into the
  // registrations response, which is re-fetched on every filter change and every
  // debounced keystroke: the event's label for its identifier does not change
  // between keystrokes, and paying a config read for each one would be a needless
  // Firestore cost on the busiest screen in the product.
  //
  // A failure leaves `identity` null, and null is honest: the table then shows the
  // identifiers the ROWS carry rather than claiming, of an event whose configuration
  // it could not read, that nobody has one.
  useEffect(() => {
    if (!authToken) return
    let live = true
    fetch(`/api/organizer/events/${eventId}/identifiers/config`, { headers: { Authorization: `Bearer ${authToken}` } })
      .then(r => (r.ok ? r.json() as Promise<{ configured?: boolean; config?: Record<string, unknown> }> : null))
      .then(body => {
        // `configured: false` means the organizer has never set this event up and the
        // endpoint answered with the platform DEFAULT — which is labelled "Bib Number".
        // Adopting that would print a running-race word over the identifier column of a
        // conference nobody has configured. An unconfigured event has no vocabulary, so
        // identity stays null and the table falls back to what the ROWS were issued
        // under. (Found in browser QA, not in a test.)
        if (!live || !body?.config || body.configured !== true) return
        const cfg = body.config
        const tag = cfg.tagMapping as { enabled?: unknown; label?: unknown } | undefined
        setIdentity({
          identifierEnabled: cfg.enabled === true,
          identifierLabel:   typeof cfg.label === 'string' && cfg.label.trim() ? cfg.label : IDENTIFIER_GENERIC_LABEL,
          tagsEnabled:       tag?.enabled === true,
          tagLabel:          typeof tag?.label === 'string' && tag.label.trim() ? tag.label : TIMING_TAG_GENERIC_LABEL,
          // RD-BIB-01 · the configured ranges travel with the vocabulary, so manual
          // entry can say which numbers this participant's pass allows BEFORE
          // anything is submitted. The engine still decides; this only means the
          // organizer finds out while typing instead of after pressing a button.
          pools:             Array.isArray(cfg.pools) ? (cfg.pools as EventIdentity['pools']) : undefined,
        })
      })
      .catch(() => { /* identity stays null — the honest unknown */ })
    return () => { live = false }
  }, [authToken, eventId])

  // ── Handle drawer updates ──────────────────────────────────────────────────

  function handleRegistrationUpdate(id: string, updates: Partial<SerializedRegistration>) {
    setData(prev => {
      if (!prev) return prev
      const updated = prev.registrations.map(r => r.id === id ? { ...r, ...updates } : r)
      // Incremental stats update — correct even on partial (paginated) pages
      const old = prev.registrations.find(r => r.id === id)
      const s   = { ...prev.stats }
      if (old && updates.status && old.status !== updates.status) {
        if (old.status === 'confirmed')  s.confirmed  = Math.max(0, s.confirmed  - 1)
        if (old.status === 'cancelled')  s.cancelled  = Math.max(0, s.cancelled  - 1)
        if (old.status === 'pending')    s.pending    = Math.max(0, s.pending    - 1)
        if (old.status === 'waitlisted') s.waitlisted = Math.max(0, s.waitlisted - 1)
        if (old.status === 'rejected')   s.rejected   = Math.max(0, (s.rejected ?? 0) - 1)
        if (updates.status === 'confirmed')  s.confirmed++
        if (updates.status === 'cancelled')  s.cancelled++
        if (updates.status === 'pending')    s.pending++
        if (updates.status === 'waitlisted') s.waitlisted++
        if (updates.status === 'rejected')   s.rejected = (s.rejected ?? 0) + 1
        s.total = s.confirmed + s.pending + s.cancelled + s.waitlisted + (s.rejected ?? 0)
      }
      if (old && typeof updates.checkedIn === 'boolean' && old.checkedIn !== updates.checkedIn) {
        s.checkedIn = updates.checkedIn
          ? (s.checkedIn ?? 0) + 1
          : Math.max(0, (s.checkedIn ?? 0) - 1)
      }
      return { ...prev, registrations: updated, stats: s }
    })
    setSelected(prev => prev?.id === id ? { ...prev, ...updates } : prev)
  }

  // ── Derived ────────────────────────────────────────────────────────────────

  const filtered = useMemo(() => {
    if (!data) return []
    return data.registrations
      .filter(r => {
        if (passFilter    && r.passId        !== passFilter)    return false
        if (statusFilter  && r.status        !== statusFilter)  return false
        if (paymentFilter && r.paymentStatus !== paymentFilter) return false
        if (checkinFilter === 'checked_in'     && !r.checkedIn) return false
        if (checkinFilter === 'not_checked_in' && r.checkedIn)  return false
        if (dateFrom) {
          const from = new Date(dateFrom + 'T00:00:00')
          if (!r.registeredAt || new Date(r.registeredAt) < from) return false
        }
        if (dateTo) {
          const to = new Date(dateTo + 'T23:59:59')
          if (!r.registeredAt || new Date(r.registeredAt) > to)   return false
        }
        // RD-EVENT-12 · No text predicate here any more.
        //
        // Search is resolved SERVER-side, so re-matching its results could only remove
        // rows the server deliberately returned. Worse, this ran on `search` — the
        // UNDEBOUNCED value — while the request used `debouncedSearch`, so the table
        // emptied itself letter by letter while the real query was still in flight. That
        // is what an organizer experienced as "search is not working".
        //
        // The structured predicates above stay: they are the documented safety net for
        // the server's index-miss fallback (`buildQuery(false)`), which returns a wider
        // set on a filter combination no composite index covers.
        return true
      })
      .sort((a, b) => {
        let av = '', bv = ''
        if (sortKey === 'name')        { av = a.attendee.name; bv = b.attendee.name }
        else if (sortKey === 'status') { av = a.status;        bv = b.status        }
        else                           { av = a.registeredAt ?? ''; bv = b.registeredAt ?? '' }
        return sortDir === 'asc' ? av.localeCompare(bv) : bv.localeCompare(av)
      })
  }, [data, passFilter, statusFilter, checkinFilter, paymentFilter, dateFrom, dateTo, sortKey, sortDir])

  // GA-7C S2/P5: bound the number of RENDERED rows. all-mode (search/filter) can load
  // up to 2000 rows; rendering them all — across BOTH the mobile-card and desktop-table
  // layouts — produces thousands of DOM nodes and janky per-keystroke filtering. The
  // full `filtered` set still drives the counts and select-all; only the rendered slice
  // is capped, reusing the existing table/card markup (no virtualization dependency).
  const RENDER_CAP = 250
  const visible = filtered.length > RENDER_CAP ? filtered.slice(0, RENDER_CAP) : filtered
  const renderCapped = filtered.length > RENDER_CAP

  // RD-EVENT-21 · the operational identity columns. Derived from the event's own
  // configuration where it is known and from the rows themselves where it is not, so
  // an event that issues no identifiers gains no column of dashes and an event whose
  // config could not be read still shows the numbers its people are carrying.
  const idMode   = identifierColumnMode(identity, visible)
  const idLabel  = identifierColumnLabel(identity, visible)
  const showTags = showTimingTagColumn(identity)
  const tagLabel = identity?.tagLabel ?? TIMING_TAG_GENERIC_LABEL

  function toggleSort(key: SortKey) {
    if (sortKey === key) setSortDir(d => d === 'asc' ? 'desc' : 'asc')
    else { setSortKey(key); setSortDir('desc') }
  }

  function toggleSelect(id: string) {
    setSelectedIds(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }
  function selectPage()     { setSelectedIds(new Set(filtered.map(r => r.id))) }
  function clearSelection() { setSelectedIds(new Set()) }

  const hasActiveFilters = !!(search || passFilter || statusFilter || checkinFilter || paymentFilter || couponFilter || dateFrom || dateTo)
  const currentPage      = cursorStack.length + 1
  // Pending registrations among the current selection — drives Approve/Reject visibility
  const pendingSelected  = filtered.filter(r => selectedIds.has(r.id) && r.status === 'pending').length

  // ── Loading / error states ─────────────────────────────────────────────────

  if (loading) {
    return (
      <div className="p-6">
        <div className="mb-6 h-7 w-48 animate-pulse rounded-lg bg-muted motion-reduce:animate-none" />
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          {[1, 2, 3, 4].map(i => <div key={i} className="h-20 animate-pulse rounded-xl bg-muted motion-reduce:animate-none" />)}
        </div>
        <div className="mt-6 h-10 animate-pulse rounded-xl bg-muted motion-reduce:animate-none" />
        <div className="mt-3 h-64 animate-pulse rounded-xl bg-muted motion-reduce:animate-none" />
      </div>
    )
  }

  if (error) {
    // RD-EVENT-12 · Fixed copy per code — the raw server message used to be printed
    // here. 404 and 403 deliberately share one sentence: telling an unauthorised caller
    // that an event exists is itself a disclosure.
    const copy = error === 'forbidden' || error === 'not-found'
      ? { title: 'Registrations are not available',
          body:  'This event does not exist in your workspace, or your access to it was removed.' }
      : error === 'signed-out'
        ? { title: 'You are signed out', body: 'Sign in again to manage registrations.' }
        : { title: "Registrations couldn't be loaded",
            body:  'Nothing has changed — this is a problem reading the list, not a problem with your event.' }

    return (
      <div role="alert" className="flex min-h-[60vh] flex-col items-center justify-center gap-4 p-6 text-center">
        <div className="flex size-12 items-center justify-center rounded-pill bg-destructive/10">
          <XCircle className="size-6 text-destructive" aria-hidden />
        </div>
        <div>
          <p className="text-fs-md font-semibold text-foreground">{copy.title}</p>
          <p className="mt-1 max-w-md text-fs-sm text-muted-foreground">{copy.body}</p>
        </div>
        {error !== 'forbidden' && error !== 'not-found' && (
          <button
            type="button"
            // RD-EVENT-12 · This was `window.location.reload()`, which throws away the
            // whole page — filters, selection and scroll included — to re-run one
            // request. Retry now issues that request and nothing else.
            onClick={() => { setError(null); refreshList() }}
            className="inline-flex h-11 items-center gap-2 rounded-control border border-border px-4 text-fs-sm font-semibold text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
          >
            <RotateCcw className="size-3.5" aria-hidden /> Try again
          </button>
        )}
      </div>
    )
  }

  if (!data) return null

  const { eventName, eventSlug, passes, fieldLabels, stats } = data

  // RD-ORGANIZER-01 P0-3: stream the FULL filtered set from the export endpoint (bounded
  // server memory) rather than a client CSV of the loaded page. Both formats go through
  // the SAME authorized route and the SAME canonical columns — only the encoding differs.
  function downloadExport(format: 'csv' | 'xlsx') {
    const p = serverFilterParams()
    if (format === 'xlsx') p.set('format', 'xlsx')
    if (authToken) p.set('token', authToken)
    window.location.href = `/api/organizer/events/${eventId}/registrations/export?${p.toString()}`
  }

  function handleBulkExport() {
    const rows = filtered.filter(r => selectedIds.has(r.id))
    if (rows.length > 0) exportToCsv(rows, eventSlug, fieldLabels, eventId)
  }

  /**
   * Re-run the CURRENT query — same filters, same page.
   *
   * RD-EVENT-12 · This used to branch: with any filter active it reloaded in `all=true`
   * mode, because filtering was a browser concern and the browser needed the whole set.
   * Every predicate is server-side now, so refreshing a filtered view is just the same
   * paginated request again — and no longer costs up to 2,000 document reads.
   */
  function refreshList() {
    void doFetch({
      allMode: false,
      limit:   pageSize,
      cursor:  cursorStack.length > 0 ? cursorStack[cursorStack.length - 1] : null,
    })
  }

  async function handleBulkAction(action: 'check_in' | 'cancel' | 'restore' | 'resend_email') {
    if (!authToken || selectedIds.size === 0) return
    // OE-1: check-in & restore run as background jobs (chunked, resumable, capacity-safe).
    if (action === 'check_in' || action === 'restore') { await createBulkJob(action); return }
    setBulkLoading(action)
    setBulkFeedback(null)
    try {
      const res  = await fetch(`/api/organizer/events/${eventId}/registrations/bulk`, {
        method:  'POST',
        headers: { Authorization: `Bearer ${authToken}`, 'Content-Type': 'application/json' },
        body:    JSON.stringify({ action, registrationIds: [...selectedIds] }),
      })
      const body = await res.json() as BulkActionResponse
      if (!res.ok || !body.success) { setBulkFeedback(body.error ?? 'Bulk action failed.'); return }
      const label = { check_in: 'checked in', cancel: 'cancelled', restore: 'restored', resend_email: 'emailed' }[action]
      setBulkFeedback(`${body.succeeded} of ${body.processed} ${label} successfully.`)
      clearSelection()
      refreshList()
    } catch {
      setBulkFeedback('Network error. Please try again.')
    } finally {
      setBulkLoading(null)
    }
  }

  // ── OE-1: bulk check-in / restore background job (create → drive → progress) ──
  const bulkSleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms))

  async function createBulkJob(kind: 'check_in' | 'restore') {
    setBulkLoading(kind); setBulkFeedback(null)
    try {
      const res  = await fetch(`/api/organizer/events/${eventId}/registrations/bulk-jobs`, {
        method:  'POST',
        headers: { Authorization: `Bearer ${authToken}`, 'Content-Type': 'application/json' },
        body:    JSON.stringify({ kind, registrationIds: [...selectedIds] }),
      })
      const body = await res.json() as CreateBulkJobResponse
      if (!res.ok || !body.success) {
        setBulkFeedback((!body.success && body.error) ? body.error : 'Could not start the bulk job.')
        return
      }
      setBulkJob(body.job)
      void driveBulkJob(body.jobId)
    } catch {
      setBulkFeedback('Network error. Please try again.')
    } finally { setBulkLoading(null) }
  }

  async function driveBulkJob(jobId: string) {
    if (bulkRunning.current) return
    bulkRunning.current = true
    try {
      for (let i = 0; i < 100_000; i++) {
        const res  = await fetch(`/api/organizer/events/${eventId}/registrations/bulk-jobs/${jobId}/process`, { method: 'POST', headers: { Authorization: `Bearer ${authToken}` } })
        const json = await res.json() as ProcessBulkJobResponse
        if (!res.ok || !json.success) break
        if (json.job) setBulkJob(json.job)
        if (json.result.done) break
        if (json.result.reason === 'busy') { await bulkSleep(1500); continue }
        await bulkSleep(300)
      }
    } catch { /* the dialog's last snapshot remains; cron finishes the rest */ }
    finally { bulkRunning.current = false; refreshList() }
  }

  async function cancelBulkJob(jobId: string) {
    try {
      await fetch(`/api/organizer/events/${eventId}/registrations/bulk-jobs/${jobId}/cancel`, { method: 'POST', headers: { Authorization: `Bearer ${authToken}` } })
      setBulkJob(prev => prev ? { ...prev, status: 'cancelled' } : prev)
    } catch { /* next poll reflects it */ }
  }

  function closeBulkJob() { setBulkJob(null); clearSelection(); refreshList() }

  async function handleBulkApprove() {
    if (!authToken || pendingSelected === 0) return
    const ids = filtered.filter(r => selectedIds.has(r.id) && r.status === 'pending').map(r => r.id)
    setBulkLoading('bulk_approve')
    setBulkFeedback(null)
    try {
      const res  = await fetch('/api/organizer/registrations/bulk-approve', {
        method:  'POST',
        headers: { Authorization: `Bearer ${authToken}`, 'Content-Type': 'application/json' },
        body:    JSON.stringify({ registrationIds: ids }),
      })
      const body = await res.json() as BulkApproveResponse
      if (!res.ok || !body.success) { setBulkFeedback(body.error ?? 'Bulk approve failed.'); return }
      setBulkFeedback(`${body.succeeded} of ${body.processed} approved successfully.`)
      clearSelection()
      refreshList()
    } catch {
      setBulkFeedback('Network error. Please try again.')
    } finally {
      setBulkLoading(null)
    }
  }

  async function handleBulkReject() {
    if (!authToken || pendingSelected === 0) return
    const ids = filtered.filter(r => selectedIds.has(r.id) && r.status === 'pending').map(r => r.id)
    setBulkLoading('bulk_reject')
    setBulkFeedback(null)
    try {
      const res  = await fetch('/api/organizer/registrations/bulk-reject', {
        method:  'POST',
        headers: { Authorization: `Bearer ${authToken}`, 'Content-Type': 'application/json' },
        body:    JSON.stringify({ registrationIds: ids }),
      })
      const body = await res.json() as BulkRejectResponse
      if (!res.ok || !body.success) { setBulkFeedback(body.error ?? 'Bulk reject failed.'); return }
      setBulkFeedback(`${body.succeeded} of ${body.processed} rejected.`)
      clearSelection()
      refreshList()
    } catch {
      setBulkFeedback('Network error. Please try again.')
    } finally {
      setBulkLoading(null)
    }
  }

  return (
    <div className="p-4 sm:p-6">
      {/* OE-1 — bulk check-in/restore progress dialog */}
      {bulkJob && (() => {
        const j = bulkJob
        const total     = j.counts.total || 0
        const pct       = total ? Math.round((j.counts.processed / total) * 100) : 0
        const active    = j.status === 'pending' || j.status === 'processing'
        const remaining = Math.max(0, total - j.counts.processed)
        const verb      = j.kind === 'restore' ? 'Restore' : 'Check-in'
        const doneLabel = j.kind === 'restore' ? 'Restored' : 'Checked in'
        const statusText: Record<string, string> = { pending: 'Queued', processing: 'Processing', completed: 'Completed', failed: 'Failed', cancelled: 'Cancelled' }
        return (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
            <div role="dialog" aria-modal="true" aria-labelledby="bulkjob-title" className="w-full max-w-md rounded-2xl border border-border bg-card p-5 shadow-xl">
              <div className="mb-3 flex items-center justify-between">
                <h3 id="bulkjob-title" className="text-[15px] font-bold text-foreground">Bulk {verb}</h3>
                <span className="rounded-full bg-muted px-2 py-0.5 text-[12px] font-semibold text-muted-foreground">{statusText[j.status] ?? j.status}</span>
              </div>
              <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
                <div className="h-full rounded-full bg-primary transition-all motion-reduce:transition-none" style={{ width: `${pct}%` }} />
              </div>
              <div aria-live="polite" className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[12px] text-muted-foreground tabular-nums">
                <span>Processed {j.counts.processed}/{total} ({pct}%)</span>
                <span className="text-emerald-600">✓ {j.counts.succeeded} {doneLabel.toLowerCase()}</span>
                <span className="text-rose-600">✗ {j.counts.failed} failed</span>
                {active && <span>~{remaining} remaining</span>}
              </div>
              {j.error && <p className="mt-2 text-[12px] text-rose-600">{j.error}</p>}
              <div className="mt-4 flex items-center justify-end gap-2">
                {active
                  ? (
                    <>
                      <button type="button" onClick={() => void driveBulkJob(j.jobId)} className="rounded-lg border border-border px-3 py-1.5 text-[13px] font-semibold text-foreground hover:bg-muted/50">Resume</button>
                      <button type="button" onClick={() => void cancelBulkJob(j.jobId)} className="rounded-lg border border-border px-3 py-1.5 text-[13px] font-semibold text-rose-600 hover:bg-rose-50">Cancel</button>
                    </>
                  )
                  : <button type="button" onClick={closeBulkJob} className="rounded-lg bg-primary px-4 py-1.5 text-[13px] font-semibold text-white hover:opacity-90">Done</button>}
              </div>
            </div>
          </div>
        )
      })()}

      {/* Page header */}
      <div className="mb-6 flex items-start justify-between gap-4">
        <div>
          <Link
            href="/dashboard/events"
            className="mb-2 inline-flex items-center gap-1.5 text-[13px] font-medium text-muted-foreground hover:text-foreground"
          >
            <ChevronLeft className="size-3.5" aria-hidden />
            Events
          </Link>
          <h1 className="text-[22px] font-bold text-foreground">{eventName}</h1>
          <p className="mt-0.5 text-[13px] text-muted-foreground">Registrations</p>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {/* Team Registration 2.0 · Phase 4 — appears only when the server serves team members for this event. */}
          <TeamMembersButton eventId={eventId} getToken={getToken} onOpenRegistration={id => setSearch(id)} />
          <button
            type="button"
            onClick={() => setImportOpen(true)}
            className="inline-flex h-11 shrink-0 items-center gap-2 rounded-control border border-border bg-card px-3.5 text-fs-sm font-semibold text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 sm:h-9"
          >
            <Upload className="size-4" aria-hidden />
            Import
          </button>
          <button
            type="button"
            onClick={() => downloadExport('csv')}
            disabled={totalCount === 0}
            className="inline-flex h-11 shrink-0 items-center gap-2 rounded-control border border-border bg-card px-3.5 text-fs-sm font-semibold text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:opacity-40 sm:h-9"
          >
            <Download className="size-4" aria-hidden />
            Export CSV
          </button>
          <button
            type="button"
            onClick={() => downloadExport('xlsx')}
            disabled={totalCount === 0}
            className="inline-flex h-11 shrink-0 items-center gap-2 rounded-control border border-border bg-card px-3.5 text-fs-sm font-semibold text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:opacity-40 sm:h-9"
          >
            <Download className="size-4" aria-hidden />
            Export Excel
          </button>
        </div>
      </div>

      <ImportParticipantsDrawer
        open={importOpen}
        onClose={() => setImportOpen(false)}
        eventId={eventId}
        eventSlug={eventSlug}
        token={authToken}
        eventName={eventName}
      />

      {/* Stats — always from server (reflect full event, not just loaded page) */}
      <div className="mb-6 grid grid-cols-2 gap-3 sm:grid-cols-4">
        <StatChip icon={Users}       label="Total"     value={stats.total}     color="bg-muted/50 text-foreground"       />
        <StatChip icon={CheckCircle} label="Confirmed" value={stats.confirmed} color="bg-emerald-100 text-emerald-600"   />
        <StatChip icon={Clock}       label="Pending"   value={stats.pending}   color="bg-amber-100 text-amber-600"       />
        <StatChip icon={XCircle}     label="Cancelled" value={stats.cancelled} color="bg-red-100 text-red-500"           />
        {(stats.rejected ?? 0) > 0 && (
          <StatChip icon={XCircle}   label="Rejected"  value={stats.rejected ?? 0} color="bg-rose-100 text-rose-600"  />
        )}
      </div>

      {/* Toolbar row 1: Search + filter dropdowns */}
      <div className="mb-2 flex flex-wrap gap-2">
        <div className="relative min-w-[200px] flex-1">
          <Search className="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground/50" aria-hidden />
          <input
            ref={searchRef}
            type="search"
            placeholder="Search name, email, ticket code…"
            value={search}
            onChange={e => setSearch(e.target.value)}
            className="h-11 w-full rounded-control border border-border bg-background pl-9 pr-3.5 text-fs-sm text-foreground outline-none placeholder:text-muted-foreground focus:border-primary/60 focus:ring-2 focus:ring-primary/20 sm:h-10"
          />
          {search && (
            <button
              type="button"
              onClick={() => { setSearch(''); searchRef.current?.focus() }}
              className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground/50 hover:text-foreground"
              aria-label="Clear search"
            >
              <X className="size-3.5" aria-hidden />
            </button>
          )}
        </div>

        {passes.length > 1 && (
          <div className="relative">
            <Filter className="absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground/50" aria-hidden />
            <select
              value={passFilter}
              onChange={e => setPassFilter(e.target.value)}
              className="h-11 rounded-control border border-border bg-background pl-8 pr-3 text-fs-sm text-foreground outline-none focus:border-primary/60 focus:ring-2 focus:ring-primary/20 sm:h-10"
              aria-label="Filter by pass"
            >
              <option value="">All Passes</option>
              {passes.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </div>
        )}

        <div className="relative">
          <Filter className="absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground/50" aria-hidden />
          <select
            value={statusFilter}
            onChange={e => setStatusFilter(e.target.value)}
            className="h-11 rounded-control border border-border bg-background pl-8 pr-3 text-fs-sm text-foreground outline-none focus:border-primary/60 focus:ring-2 focus:ring-primary/20 sm:h-10"
            aria-label="Filter by registration status"
          >
            <option value="">All Statuses</option>
            <option value="confirmed">Confirmed</option>
            <option value="pending">Pending</option>
            <option value="waitlisted">Waitlisted</option>
            <option value="cancelled">Cancelled</option>
            <option value="rejected">Rejected</option>
          </select>
        </div>

        <div className="relative">
          <Filter className="absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground/50" aria-hidden />
          <select
            value={checkinFilter}
            onChange={e => setCheckinFilter(e.target.value)}
            className="h-11 rounded-control border border-border bg-background pl-8 pr-3 text-fs-sm text-foreground outline-none focus:border-primary/60 focus:ring-2 focus:ring-primary/20 sm:h-10"
            aria-label="Filter by check-in status"
          >
            <option value="">Check-In: All</option>
            <option value="checked_in">Checked In</option>
            <option value="not_checked_in">Not Checked In</option>
          </select>
        </div>

        {/*
          COUPON — server-side filtered, so it paginates over the whole matching set exactly
          like status/pass/payment do. The code list is the event's REAL configured coupons,
          fetched once on mount; nothing is hardcoded.

          There is deliberately no "Without coupon" option. `couponCode` is not written at all
          when no coupon is used, and Firestore cannot query for an absent field — the same
          reason "Not Checked In" above is a client refinement rather than a server filter.
          A "Without coupon" that silently returned everything would be worse than its absence.
        */}
        {couponCodes.length > 0 && (
          <div className="relative">
            <Tag className="absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground/50" aria-hidden />
            <select
              value={couponFilter}
              onChange={e => setCouponFilter(e.target.value)}
              className="h-11 rounded-control border border-border bg-background pl-8 pr-3 text-fs-sm text-foreground outline-none focus:border-primary/60 focus:ring-2 focus:ring-primary/20 sm:h-10"
              aria-label="Filter by coupon"
            >
              <option value="">All Coupons</option>
              <option value="with">With Coupon</option>
              {couponCodes.map(code => <option key={code} value={code}>{code}</option>)}
            </select>
          </div>
        )}

        <div className="relative">
          <Filter className="absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground/50" aria-hidden />
          <select
            value={paymentFilter}
            onChange={e => setPaymentFilter(e.target.value)}
            className="h-11 rounded-control border border-border bg-background pl-8 pr-3 text-fs-sm text-foreground outline-none focus:border-primary/60 focus:ring-2 focus:ring-primary/20 sm:h-10"
            aria-label="Filter by payment status"
          >
            <option value="">Payment: All</option>
            <option value="not_required">Free</option>
            <option value="paid">Paid</option>
            <option value="pending">Payment Pending</option>
            <option value="refund_pending">Refund Pending</option>
            <option value="refunded">Refunded</option>
          </select>
        </div>

        {hasActiveFilters && (
          <button
            type="button"
            onClick={() => {
              setSearch(''); setPassFilter(''); setStatusFilter('')
              setCheckinFilter(''); setPaymentFilter(''); setCouponFilter(''); setDateFrom(''); setDateTo('')
              searchRef.current?.focus()
            }}
            className="flex items-center gap-1.5 rounded-xl border border-border bg-card px-3 py-2 text-[13px] font-medium text-muted-foreground hover:bg-muted/50"
          >
            <X className="size-3" aria-hidden /> Clear filters
          </button>
        )}
      </div>

      {/* Toolbar row 2: Date range */}
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <Calendar className="size-3.5 shrink-0 text-muted-foreground/50" aria-hidden />
        <span className="text-[12px] text-muted-foreground">Registered:</span>
        <input
          type="date"
          value={dateFrom}
          onChange={e => setDateFrom(e.target.value)}
          className="h-8 rounded-lg border border-border bg-background px-2.5 text-[12px] text-foreground outline-none focus:border-primary/60"
          aria-label="From date"
        />
        <span className="text-[12px] text-muted-foreground">to</span>
        <input
          type="date"
          value={dateTo}
          onChange={e => setDateTo(e.target.value)}
          className="h-8 rounded-lg border border-border bg-background px-2.5 text-[12px] text-foreground outline-none focus:border-primary/60"
          aria-label="To date"
        />
      </div>

      {/* Selection controls */}
      {filtered.length > 0 && (
        <div className="mb-2 flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={filtered.every(r => selectedIds.has(r.id)) ? clearSelection : selectPage}
            className="inline-flex min-h-11 items-center rounded-control px-1 text-fs-xs font-medium text-[color:var(--primary-text)] transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 sm:min-h-9"
          >
            {filtered.every(r => selectedIds.has(r.id)) ? 'Deselect page' : `Select page (${filtered.length})`}
          </button>
          {selectedIds.size > 0 && (
            <>
              
              <span className="text-[12px] text-muted-foreground">{selectedIds.size} selected</span>
              <button type="button" onClick={clearSelection}
                className="text-[12px] font-medium text-muted-foreground hover:text-foreground">
                Clear
              </button>
            </>
          )}
        </div>
      )}

      {/* Bulk action toolbar — sticky so it stays visible while scrolling the table */}
      {selectedIds.size > 0 && (
        <div className="sticky top-4 z-20 mb-3 flex flex-wrap items-center gap-2 rounded-xl border border-primary/20 bg-card/95 px-3 py-2.5 shadow-md backdrop-blur-sm">
          <span className="mr-1 text-[14px] font-semibold text-foreground">
            {selectedIds.size} selected
            {pendingSelected > 0 && (
              <span className="ml-1.5 text-[13px] font-medium text-amber-600">
                ({pendingSelected} pending)
              </span>
            )}
          </span>

          {/* Approve / Reject — shown only when pending registrations are selected */}
          {pendingSelected > 0 && (
            <>
              <button
                type="button"
                disabled={!!bulkLoading}
                onClick={() => void handleBulkApprove()}
                className="flex items-center gap-1.5 rounded-lg border border-emerald-300 bg-emerald-50 px-3 py-1.5 text-[12px] font-semibold text-emerald-700 hover:bg-emerald-100 disabled:opacity-50"
              >
                {bulkLoading === 'bulk_approve'
                  ? <Loader2 className="size-3 animate-spin" aria-hidden />
                  : <CheckCircle className="size-3 shrink-0" aria-hidden />
                }
                Approve Selected
              </button>
              <button
                type="button"
                disabled={!!bulkLoading}
                onClick={() => void handleBulkReject()}
                className="flex items-center gap-1.5 rounded-lg border border-rose-200 bg-rose-50 px-3 py-1.5 text-[12px] font-semibold text-rose-700 hover:bg-rose-100 disabled:opacity-50"
              >
                {bulkLoading === 'bulk_reject'
                  ? <Loader2 className="size-3 animate-spin" aria-hidden />
                  : <XCircle className="size-3 shrink-0" aria-hidden />
                }
                Reject Selected
              </button>
            </>
          )}

          <button type="button" disabled={!!bulkLoading} onClick={handleBulkExport}
            className="flex items-center gap-1.5 rounded-lg border border-border bg-card px-3 py-1.5 text-[12px] font-semibold text-foreground hover:bg-muted/50 disabled:opacity-50">
            <Download className="size-3 shrink-0" aria-hidden /> Export CSV
          </button>
          <button type="button" disabled={!!bulkLoading} onClick={() => void handleBulkAction('resend_email')}
            className="flex items-center gap-1.5 rounded-lg border border-border bg-card px-3 py-1.5 text-[12px] font-semibold text-foreground hover:bg-muted/50 disabled:opacity-50">
            {bulkLoading === 'resend_email' && <Loader2 className="size-3 animate-spin" aria-hidden />}
            Resend Email
          </button>
          <button type="button" disabled={!!bulkLoading} onClick={() => void handleBulkAction('check_in')}
            className="flex items-center gap-1.5 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-1.5 text-[12px] font-semibold text-emerald-700 hover:bg-emerald-100 disabled:opacity-50">
            {bulkLoading === 'check_in' && <Loader2 className="size-3 animate-spin" aria-hidden />}
            Check In
          </button>
          <button type="button" disabled={!!bulkLoading} onClick={() => void handleBulkAction('restore')}
            className="flex items-center gap-1.5 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-1.5 text-[12px] font-semibold text-emerald-700 hover:bg-emerald-100 disabled:opacity-50">
            {bulkLoading === 'restore' && <Loader2 className="size-3 animate-spin" aria-hidden />}
            Restore
          </button>
          <button type="button" disabled={!!bulkLoading} onClick={() => void handleBulkAction('cancel')}
            className="flex items-center gap-1.5 rounded-lg border border-red-200 bg-red-50 px-3 py-1.5 text-[12px] font-semibold text-red-600 hover:bg-red-100 disabled:opacity-50">
            {bulkLoading === 'cancel' && <Loader2 className="size-3 animate-spin" aria-hidden />}
            Cancel
          </button>
          <button type="button" onClick={clearSelection} disabled={!!bulkLoading}
            className="ml-auto flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[12px] font-medium text-muted-foreground hover:bg-muted/60 hover:text-foreground disabled:opacity-50"
            aria-label="Clear selection">
            <X className="size-3.5" aria-hidden />
            Clear Selection
          </button>
        </div>
      )}
      {bulkFeedback && (
        <div className="mb-3 flex items-center justify-between rounded-xl border border-border bg-muted/20 px-4 py-2">
          <span className="text-[13px] text-muted-foreground">{bulkFeedback}</span>
          <button type="button" onClick={() => setBulkFeedback(null)}
            className="ml-2 text-muted-foreground/50 hover:text-foreground" aria-label="Dismiss">
            <X className="size-3" aria-hidden />
          </button>
        </div>
      )}

      {/* Cap warning in all-mode */}
      {isAllMode && data.registrations.length >= 2000 && (
        <div className="mb-3 rounded-xl border border-amber-200 bg-amber-50 px-4 py-2.5 text-[13px] text-amber-800">
          Showing first 2,000 registrations. Use CSV export for the complete list.
        </div>
      )}

      {/* GA-7C S2/P5: render-cap note — fewer rows are painted than match, to keep the DOM light */}
      {renderCapped && (
        <div className="mb-3 rounded-xl border border-border bg-muted/30 px-4 py-2.5 text-[13px] text-muted-foreground">
          Showing the first {RENDER_CAP} of {filtered.length.toLocaleString('en-IN')} matching registrations. Refine your search, or export to CSV for the full list.
        </div>
      )}

      {/* RD-EVENT-12 · What the search actually searched.
          A free-text query is a bounded server-side scan. When it reaches its ceiling
          there may be matches it never saw, and saying so is the difference between an
          answer and a guess. An exact email/ticket/phone lookup is unbounded, so it says
          nothing at all. */}
      {searchInfo?.truncated && (
        <div
          role="status"
          className="mb-3 flex items-start gap-2 rounded-control border border-warning/30 bg-warning/[0.06] px-3.5 py-2.5"
        >
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-warning" aria-hidden />
          <p className="text-fs-xs text-muted-foreground">
            Searched the {searchInfo.scanLimit.toLocaleString('en-IN')} most recent
            registrations — there may be older matches this did not reach. Search by email
            address or registration code to find anyone at any point in the event.
          </p>
        </div>
      )}
      {searchInfo?.capped && !searchInfo.truncated && (
        <div role="status" className="mb-3 rounded-control border border-border bg-muted/30 px-3.5 py-2.5">
          <p className="text-fs-xs text-muted-foreground">
            More than {filtered.length} registrations match. Narrow the search, or export
            the filtered set for the full list.
          </p>
        </div>
      )}

      {/* Result count */}
      <div className="mb-2 flex items-center gap-2 text-[12px] text-muted-foreground">
        {pageLoading && <Loader2 className="size-3.5 animate-spin" aria-hidden />}
        <span>
          {isAllMode ? (
            <>Showing <span className="font-semibold text-foreground">{filtered.length}</span> of <span className="font-semibold text-foreground">{totalCount}</span> total</>
          ) : (
            <>Page <span className="font-semibold text-foreground">{currentPage}</span> · showing <span className="font-semibold text-foreground">{filtered.length}</span> of <span className="font-semibold text-foreground">{totalCount}</span> total</>
          )}
        </span>
      </div>

      {/* Content */}
      {filtered.length === 0 ? (
        <div className="flex flex-col items-center gap-3 rounded-2xl border border-border bg-card py-16 text-center">
          <Users className="size-10 text-muted-foreground/20" aria-hidden />
          {/* RD-EVENT-12 · Three different facts, three different sentences. "No results"
              on an event with no registrations reads as a broken filter; "no registrations
              yet" on a search that matched nothing reads as a broken event. A FAILED
              request never reaches here — `error` is rendered above, so an error can
              never be mistaken for an empty result. */}
          <p className="text-[14px] font-semibold text-foreground">
            {totalCount === 0
              ? 'No registrations yet'
              : hasActiveFilters
                ? 'No one matches these filters'
                : 'Nothing to show on this page'}
          </p>
          <p className="text-[13px] text-muted-foreground">
            {totalCount === 0
              ? 'Registrations will appear here once attendees sign up.'
              : hasActiveFilters
                ? 'Try a different search, or clear the filters to see everyone.'
                : 'Go back a page, or clear the filters to start again.'}
          </p>
        </div>
      ) : (
        <div className="relative">
          {pageLoading && (
            <div className="absolute inset-0 z-10 flex items-center justify-center rounded-2xl bg-background/60 backdrop-blur-[1px]">
              <Loader2 className="size-7 animate-spin text-primary motion-reduce:animate-none" aria-hidden />
            </div>
          )}

          {/* Mobile card list — shown below md */}
          <div className="space-y-2 xl:hidden">
            {visible.map(reg => {
              const sm = statusMeta(reg.status)
              return (
                <div key={reg.id} className={cn('rounded-2xl border border-border bg-card p-4 shadow-sm', selectedIds.has(reg.id) && 'border-primary/30 bg-primary/[0.02]')}>
                  <div className="flex items-start gap-3">
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-[14px] font-semibold text-foreground">{reg.attendee.name}</p>
                      <p className="truncate text-[12px] text-muted-foreground">{reg.attendee.email}</p>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <span className={`rounded-full px-2.5 py-0.5 text-[12px] font-semibold ${sm.cls}`}>
                        {sm.label}
                      </span>
                      <label className="flex min-h-11 min-w-11 cursor-pointer items-center justify-center">
                        <input
                          type="checkbox"
                          checked={selectedIds.has(reg.id)}
                          onChange={e => { e.stopPropagation(); toggleSelect(reg.id) }}
                          aria-label={`Select ${reg.attendee.name}`}
                          className="size-4 cursor-pointer"
                        />
                      </label>
                    </div>
                  </div>
                  {/* RD-EVENT-21 · on a phone the identifier gets its own line rather
                      than a place in the metadata run: this is the value an operator is
                      matching against something printed, and it must be findable at a
                      glance in a stack of cards. The pass sits beside it because the
                      identifier is pass-aware — "5001" means something different in the
                      5 KM pool than in the 10 KM one. */}
                  {idMode !== 'hidden' && (
                    <div className="mt-2.5 flex items-baseline justify-between gap-3 rounded-control border border-border bg-muted/[0.04] px-3 py-2">
                      <span className="text-fs-2xs uppercase tracking-wider text-muted-foreground">{idLabel}</span>
                      {(() => {
                        const v = resolveIdentifierValue(reg)
                        return v
                          ? <span className="font-mono text-fs-md font-bold tabular-nums text-foreground">{v}</span>
                          : <span className="text-fs-xs text-muted-foreground">{emptyIdentifierText(idMode)}</span>
                      })()}
                    </div>
                  )}
                  {showTags && resolveTimingTag(reg) && (
                    <div className="mt-1.5 flex items-baseline justify-between gap-3 px-3">
                      <span className="text-fs-2xs uppercase tracking-wider text-muted-foreground">{tagLabel}</span>
                      <span className="font-mono text-fs-xs text-muted-foreground">{resolveTimingTag(reg)}</span>
                    </div>
                  )}
                  <div className="mt-2.5 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[13px] text-muted-foreground">
                    <span className="font-mono">{reg.ticketCode}</span>
                    <span aria-hidden>·</span>
                    <span>{reg.passName}</span>
                    <span aria-hidden>·</span>
                    <span>{fmtDateShort(reg.registeredAt)}</span>
                    {reg.checkedIn && (
                      <><span aria-hidden>·</span><span className={cn('font-medium', accent('verify').fg)}>Checked in</span></>
                    )}
                    {reg.paymentStatus === 'refunded' && (
                      <><span aria-hidden>·</span><span className={cn('font-medium', accent('pending').fg)}>Refunded</span></>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => setSelected(reg)}
                    className="mt-3 inline-flex min-h-11 w-full items-center justify-center gap-1.5 rounded-control border border-border bg-muted/20 text-fs-xs font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                  >
                    <Eye className="size-3.5" aria-hidden />
                    View Details
                  </button>
                </div>
              )
            })}
          </div>

          {/* Desktop table — shown md and above */}
          <div className="hidden overflow-hidden rounded-2xl border border-border bg-card shadow-sm xl:block">
            <div className="overflow-x-auto">
              <table className="w-full text-[13px]" role="table">
                <thead>
                  <tr className="border-b border-border/60 bg-muted/[0.03]">
                    {/* RD-EVENT-21 · the box stays 13px, its TARGET becomes 44px.
                        A label around the input enlarges the hit area without changing
                        the visual density of the table — measured at 13px in the
                        browser, which is unusable on the tablets this table serves. */}
                    <th scope="col" className="w-12 px-3 py-1">
                      <label className="flex min-h-11 cursor-pointer items-center justify-center">
                        <input
                          type="checkbox"
                          checked={filtered.length > 0 && filtered.every(r => selectedIds.has(r.id))}
                          onChange={e => e.target.checked ? selectPage() : clearSelection()}
                          aria-label="Select all on page"
                          className="cursor-pointer"
                        />
                      </label>
                    </th>
                    {/* RD-EVENT-21 · columns in OPERATIONAL priority, and only the
                        columns this event actually has.
                        • Participant absorbs the former separate Email column, and the
                          Phone column is gone: a phone number down every row is PII on
                          screen that the drawer, the search and the export all still
                          provide.
                        • The identifier sits immediately after the participant, because
                          it is the second thing a desk operator looks for.
                        • `cls` hides the lower-priority columns on narrower desktops
                          instead of letting ten columns crush each other. */}
                    {[
                      { key: 'name'        as SortKey,  label: 'Participant', cls: '' },
                      ...(idMode !== 'hidden' ? [{ key: null, label: idLabel, cls: '' }] : []),
                      ...(showTags          ? [{ key: null, label: tagLabel, cls: 'hidden 2xl:table-cell' }] : []),
                      { key: null,                      label: 'Pass',      cls: '' },
                      // Measured, not guessed: at 1280 — a very common laptop — Ticket
                      // and Discount together pushed Check-In and the row action off
                      // the right edge. The ticket code is in the drawer, in the mobile
                      // card, in the export and in search; Check-In is what an operator
                      // scans a list for, so the ticket is the one that waits for width.
                      { key: null,                      label: 'Ticket',    cls: 'hidden 2xl:table-cell' },
                      { key: null,                      label: 'Discount',  cls: 'hidden 2xl:table-cell' },
                      // Stays visible at every desktop width: this header IS the
                      // registeredAt sort control, and hiding it would take the sort
                      // away rather than just the column.
                      { key: 'registeredAt' as SortKey, label: 'Date',      cls: '' },
                      { key: 'status'      as SortKey,  label: 'Status',    cls: '' },
                      { key: null,                      label: 'Payment',   cls: '' },
                      { key: null,                      label: 'Check-In',  cls: '' },
                      { key: null,                      label: '',          cls: '' },
                    ].map(({ key, label, cls }) => (
                      <th
                        key={label || 'actions'}
                        scope="col"
                        aria-sort={key ? (sortKey === key ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none') : undefined}
                        className={cn('px-4 py-3 text-left text-[12px] font-semibold uppercase tracking-wider text-muted-foreground', cls)}
                      >
                        {key ? (
                          <button
                            type="button"
                            onClick={() => toggleSort(key)}
                            // RD-EVENT-12 · A real target and a visible focus ring. The
                            // sort control was a bare flex row with neither.
                            className="inline-flex min-h-11 items-center gap-1 rounded-control px-1 transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 sm:min-h-9"
                          >
                            {label}
                            {/* The arrow was `text-muted-foreground/30` — 1.62:1, invisible.
                                It is decorative (the column carries `aria-sort`), but a
                                decoration nobody can see is not a decoration. */}
                            <span className={cn(sortKey === key ? 'text-foreground' : 'text-muted-foreground')} aria-hidden>
                              {sortKey === key ? (sortDir === 'asc' ? '↑' : '↓') : '↕'}
                            </span>
                          </button>
                        ) : label}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {visible.map(reg => {
                    const sm = statusMeta(reg.status)
                    return (
                      <tr key={reg.id} className={cn('border-b border-border/30 transition-colors last:border-0', selectedIds.has(reg.id) ? 'bg-primary/[0.03]' : 'hover:bg-muted/[0.03]')}>
                        <td className="px-3 py-1">
                          <label className="flex min-h-11 cursor-pointer items-center justify-center">
                            <input
                              type="checkbox"
                              checked={selectedIds.has(reg.id)}
                              onChange={() => toggleSelect(reg.id)}
                              aria-label={`Select ${reg.attendee.name}`}
                              className="cursor-pointer"
                            />
                          </label>
                        </td>
                        {/* PARTICIPANT — the person, and the one secondary field that
                            identifies them. Two lines instead of two columns. */}
                        {/* A very long name wrapped to four lines and made the row three
                            times the height of its neighbours, which breaks a table an
                            operator scans down. Bounded and truncated, with the full
                            value on hover and in the drawer. */}
                        <td className="max-w-[240px] px-4 py-3">
                          <p className="truncate font-medium text-foreground" title={reg.attendee.name}>{reg.attendee.name}</p>
                          <p className="truncate text-fs-2xs text-muted-foreground" title={reg.attendee.email}>{reg.attendee.email}</p>
                        </td>
                        {/* IDENTIFIER — the number the person is physically carrying, and
                            the reason a desk operator is looking at this table at all. It
                            is the strongest thing in the row after the name: tabular so a
                            column of numbers aligns, and never dressed as a pill, because
                            it is a value and not a state. */}
                        {idMode !== 'hidden' && (
                          <td className="whitespace-nowrap px-4 py-3">
                            {(() => {
                              const v = resolveIdentifierValue(reg)
                              if (v) return <span className="font-mono text-fs-sm font-bold tabular-nums text-foreground">{v}</span>
                              return (
                                <span className="text-fs-xs text-muted-foreground">
                                  <span aria-hidden>{idMode === 'configured' ? IDENTIFIER_UNASSIGNED : '—'}</span>
                                  <span className="sr-only">{`${idLabel}: ${emptyIdentifierText(idMode)}`}</span>
                                </span>
                              )
                            })()}
                          </td>
                        )}
                        {/* TIMING TAG — a DIFFERENT credential, deliberately styled
                            differently from the identifier so the two can never be read
                            as the same number. Only the currently assigned one. */}
                        {showTags && (
                          <td className="hidden whitespace-nowrap px-4 py-3 2xl:table-cell">
                            {(() => {
                              const t = resolveTimingTag(reg)
                              if (t) return <span className="font-mono text-fs-2xs text-muted-foreground">{t}</span>
                              return (
                                <span className="text-fs-xs text-muted-foreground">
                                  <span aria-hidden>—</span>
                                  <span className="sr-only">{`${tagLabel}: none assigned`}</span>
                                </span>
                              )
                            })()}
                          </td>
                        )}
                        <td className="whitespace-nowrap px-4 py-3 text-muted-foreground">{reg.passName}</td>
                        <td className="hidden whitespace-nowrap px-4 py-3 font-mono text-[12px] text-muted-foreground 2xl:table-cell">{reg.ticketCode}</td>
                        {/* DISCOUNT — derived from values already on the row, so this column
                            costs no query and no extra read. Silent for an ordinary paid
                            registration: repeating "No discount" down the page is noise. */}
                        <td className="hidden whitespace-nowrap px-4 py-3 2xl:table-cell">
                          {(() => {
                            const cell = couponCellText(reg)
                            if (!cell) return <span className="text-fs-sm text-muted-foreground"><span aria-hidden>—</span><span className="sr-only">Not provided</span></span>
                            return (
                              <span className="inline-flex flex-col leading-tight">
                                {cell.code && (
                                  <span className="font-mono text-[12px] font-semibold text-primary">{cell.code}</span>
                                )}
                                <span className="text-[12px] text-muted-foreground">{cell.note}</span>
                              </span>
                            )
                          })()}
                        </td>
                        <td className="whitespace-nowrap px-4 py-3 text-muted-foreground">{fmtDateShort(reg.registeredAt)}</td>
                        <td className="px-4 py-3">
                          <span className={`inline-flex rounded-full px-2.5 py-0.5 text-[13px] font-semibold ${sm.cls}`}>
                            {sm.label}
                          </span>
                        </td>
                        {/* PAYMENT — the screen has a payment FILTER and had no payment
                            column, so a filtered view gave no feedback about what it had
                            filtered to. Typography, not another pill: a second pill beside
                            Status turns the row into a wall of badges. The refund wording
                            is the canonical one, shared with the export. */}
                        <td className="whitespace-nowrap px-4 py-3">
                          {(() => {
                            const refund = refundLabel(reg)
                            if (refund) return <span className={cn('text-fs-sm font-medium', accent('pending').fg)}>{refund}</span>
                            if (reg.paymentStatus === 'paid')    return <span className={cn('text-fs-sm font-medium', accent('money').fg)}>Paid</span>
                            if (reg.paymentStatus === 'pending') return <span className={cn('text-fs-sm font-medium', accent('pending').fg)}>Pending</span>
                            return (
                              <span className="text-fs-sm text-muted-foreground">
                                <span aria-hidden>{reg.amount === 0 ? 'Free' : '—'}</span>
                                <span className="sr-only">{reg.amount === 0 ? 'Free registration' : 'No payment required'}</span>
                              </span>
                            )
                          })()}
                        </td>
                        <td className="px-4 py-3">
                          {/* RD-EVENT-12 · `text-emerald-600` measured 3.65:1 and the
                              placeholder dash 1.93:1 — a column an operator scans at a
                              gate, in two colours neither of which met AA. The dash also
                              needs a screen-reader word: "—" alone is announced as
                              nothing, so a row reads as if the column were missing. */}
                          {reg.checkedIn ? (
                            <span className={cn('inline-flex items-center gap-1 text-fs-sm font-medium', accent('verify').fg)}>
                              <CheckCircle className="size-3.5" aria-hidden /> Yes
                            </span>
                          ) : (
                            <span className="text-fs-sm text-muted-foreground">
                              <span aria-hidden>—</span>
                              <span className="sr-only">Not checked in</span>
                            </span>
                          )}
                        </td>
                        <td className="px-4 py-3">
                          <button
                            type="button"
                            onClick={() => setSelected(reg)}
                            // RD-EVENT-21 · was `size-7` — a 28px target, below the 44px
                            // minimum on the tablets this "desktop" table also serves, and
                            // at `text-muted-foreground/50` it was nearly invisible. Full
                            // touch target up to lg, compact on a mouse-driven desktop.
                            className="flex min-h-11 min-w-11 items-center justify-center rounded-control text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 lg:min-h-9 lg:min-w-9"
                            aria-label={`View details for ${reg.attendee.name}`}
                          >
                            <Eye className="size-3.5" aria-hidden />
                          </button>
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* Pagination controls — hidden when search/filter is active (all-mode) */}
      {!isAllMode && (
        <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-1.5 text-[13px] text-muted-foreground">
            <span>Per page:</span>
            {([25, 50, 100] as const).map(n => (
              <button
                key={n}
                type="button"
                disabled={pageLoading}
                onClick={() => {
                  setPageSize(n)
                  setCursorStack([])
                  doFetch({ allMode: false, limit: n, cursor: null })
                }}
                className={cn(
                  'inline-flex min-h-11 items-center rounded-control border px-2.5 text-fs-xs font-medium transition-colors sm:min-h-9',
                  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40',
                  // `text-primary` on a primary tint measures 4.27:1 — the known
                  // product-wide ceiling. `--primary-text` is the AA pair for brand TEXT.
                  pageSize === n
                    ? 'border-primary/40 bg-primary/[0.08] text-[color:var(--primary-text)]'
                    : 'border-border bg-card text-foreground hover:bg-muted',
                )}
              >
                {n}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-3">
            <span className="text-[13px] text-muted-foreground">
              Page <span className="font-semibold text-foreground">{currentPage}</span>
              {totalCount > 0 && (
                <> · <span className="font-semibold text-foreground">{totalCount}</span> total</>
              )}
            </span>
            <div className="flex gap-1.5">
              <button
                type="button"
                disabled={cursorStack.length === 0 || pageLoading}
                onClick={() => {
                  const newStack  = cursorStack.slice(0, -1)
                  setCursorStack(newStack)
                  const prevCursor = newStack.length > 0 ? newStack[newStack.length - 1] : null
                  doFetch({ allMode: false, limit: pageSize, cursor: prevCursor })
                }}
                className="inline-flex h-11 items-center gap-1 rounded-control border border-border bg-card px-3 text-fs-xs font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:cursor-not-allowed disabled:opacity-40 sm:h-9"
              >
                <ChevronLeft className="size-3.5" aria-hidden /> Prev
              </button>
              <button
                type="button"
                disabled={!hasMore || pageLoading}
                onClick={() => {
                  if (!nextCursor) return
                  const cur = nextCursor
                  setCursorStack(prev => [...prev, cur])
                  doFetch({ allMode: false, limit: pageSize, cursor: cur })
                }}
                className="inline-flex h-11 items-center gap-1 rounded-control border border-border bg-card px-3 text-fs-xs font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:cursor-not-allowed disabled:opacity-40 sm:h-9"
              >
                Next <ChevronRight className="size-3.5" aria-hidden />
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Registration details drawer */}
      {selected && (
        <RegistrationDrawer
          reg={selected}
          eventId={eventId}
          fieldLabels={fieldLabels}
          token={authToken}
          identity={identity}
          onClose={() => setSelected(null)}
          onUpdate={updates => handleRegistrationUpdate(selected.id, updates)}
        />
      )}
    </div>
  )
}
