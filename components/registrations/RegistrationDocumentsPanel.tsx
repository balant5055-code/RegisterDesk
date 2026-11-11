'use client'

// RD-REG-DOCS-01 · the documents a participant attached to their registration, in the organizer's
// registration drawer. Each Download asks the server for a 2-minute signed link
// (GET /api/organizer/registrations/{id}/documents/{documentId}), which re-checks ownership and
// records the access; no link is kept or shown. A missing object is reported, never thrown.

import { useState } from 'react'
import { Download, FileText, Loader2 } from 'lucide-react'
import { formatFileSize, type RegistrationDocumentRecord } from '@/lib/registrations/participantUploads'

const KIND: Record<string, string> = { 'application/pdf': 'PDF', 'image/jpeg': 'JPG', 'image/png': 'PNG', 'image/webp': 'WebP' }

function when(iso: string): string {
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' })
}

export function RegistrationDocumentsPanel({ registrationId, documents, token }: {
  registrationId: string
  documents:      RegistrationDocumentRecord[] | undefined
  token:          string
}) {
  const [busy, setBusy] = useState<string | null>(null)
  const [errors, setErrors] = useState<Record<string, string>>({})
  if (!documents || documents.length === 0) return null

  async function open(doc: RegistrationDocumentRecord) {
    setBusy(doc.uploadId)
    setErrors(e => { const n = { ...e }; delete n[doc.uploadId]; return n })
    try {
      const res = await fetch(
        `/api/organizer/registrations/${encodeURIComponent(registrationId)}/documents/${encodeURIComponent(doc.uploadId)}`,
        { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store' },
      )
      const body = await res.json().catch(() => ({})) as { url?: string; error?: string }
      if (!res.ok || !body.url) throw new Error(body.error ?? 'Could not open this document.')
      const a = document.createElement('a')
      a.href = body.url
      a.rel = 'noopener'
      document.body.appendChild(a)
      a.click()
      a.remove()
    } catch (e) {
      setErrors(prev => ({ ...prev, [doc.uploadId]: e instanceof Error ? e.message : 'Could not open this document.' }))
    } finally {
      setBusy(null)
    }
  }

  return (
    <div>
      <p className="mb-2 text-[12px] font-semibold uppercase tracking-wider text-muted-foreground">Documents</p>
      <ul className="overflow-hidden rounded-xl border border-border bg-card">
        {documents.map(doc => (
          <li key={doc.uploadId} className="border-b border-border/40 px-4 py-3 last:border-0">
            <div className="flex items-start gap-3">
              <FileText className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
              <div className="min-w-0 flex-1">
                <p className="text-[13px] font-medium text-muted-foreground">{doc.fieldLabel || 'Document'}</p>
                <p className="mt-0.5 truncate text-[13px] text-foreground" title={doc.originalFilename}>{doc.originalFilename}</p>
                <p className="mt-0.5 text-[12px] text-muted-foreground">
                  {KIND[doc.mimeType] ?? doc.mimeType} · {formatFileSize(doc.size)} · Uploaded {when(doc.uploadedAt)}
                </p>
                {errors[doc.uploadId] && <p role="alert" className="mt-1 text-[12px] text-destructive">{errors[doc.uploadId]}</p>}
              </div>
              <button
                type="button" onClick={() => void open(doc)} disabled={busy !== null}
                aria-label={`Download ${doc.fieldLabel || 'document'}: ${doc.originalFilename}`}
                className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-border px-2.5 text-[12px] font-semibold text-foreground hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:opacity-50"
              >
                {busy === doc.uploadId ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : <Download className="size-3.5" aria-hidden />}
                Download
              </button>
            </div>
          </li>
        ))}
      </ul>
      <p className="mt-1.5 text-[11.5px] text-muted-foreground">Documents may contain personal information. Each download is recorded.</p>
    </div>
  )
}
