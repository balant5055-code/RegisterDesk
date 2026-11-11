'use client'

// RD-REG-DOCS-01 · the participant's document picker for a File Upload field.
//
// choose → quick checks (type, size) → POST /api/registrations/uploads/prepare → PUT the bytes to
// the signed URL (with progress) → POST /complete (the server checks the real size and content) →
// the field's value becomes the upload REFERENCE the registration submits. Nothing here is the
// enforcement: every step is re-decided on the server. Remove / replace work until submission.
//
// When the event does not accept documents (any of the three controls off) the field shows a plain
// "unavailable" note — never a text box pretending to be an upload — and the rest of the form works.

import { createContext, useContext, useEffect, useId, useRef, useState } from 'react'
import { FileText, Loader2, RotateCcw, Trash2, Upload, CheckCircle2 } from 'lucide-react'
import { cn } from '@/lib/utils/cn'
import { useAuth } from '@/components/auth/AuthProvider'
import type { FormField } from '@/components/wizard/registrationFormConfig'
import {
  acceptAttribute, checkDeclaredFile, describeFileRules, fileFieldConfig, formatFileSize, parseDocumentReference,
} from '@/lib/registrations/participantUploads'
import { FieldShell } from './formControls'

export type DocumentUploadStatus = 'checking' | 'enabled' | 'disabled'

/**
 * Below `lg` the page has a FIXED checkout bar (RegisterClient, `lg:hidden`). This bottom scroll
 * margin tells the browser that strip is covered, so focusing a document action or revealing the box
 * keeps it above the bar. Desktop has no bar, so no margin there.
 */
const CLEAR_MOBILE_BAR = 'scroll-mb-[calc(7rem+env(safe-area-inset-bottom))] lg:scroll-mb-0'

export const DocumentUploadContext = createContext<{ slug: string; status: DocumentUploadStatus }>({ slug: '', status: 'disabled' })

type Phase =
  | { kind: 'idle' }
  | { kind: 'uploading'; name: string; size: number; progress: number }
  | { kind: 'verifying'; name: string; size: number }
  | { kind: 'done'; name: string; size: number }
  | { kind: 'error'; message: string; file: File | null }

async function postJson<T>(url: string, body: unknown, token: string | null): Promise<T> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  })
  const json = await res.json().catch(() => ({})) as T & { error?: string }
  if (!res.ok) throw new Error(json.error ?? 'The upload failed. Please try again.')
  return json
}

function putWithProgress(url: string, file: File, mime: string, onProgress: (p: number) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('PUT', url)
    xhr.setRequestHeader('Content-Type', mime)
    xhr.upload.onprogress = e => { if (e.lengthComputable) onProgress(Math.round((e.loaded / e.total) * 100)) }
    xhr.onload = () => (xhr.status >= 200 && xhr.status < 300 ? resolve() : reject(new Error('The upload was interrupted. Please try again.')))
    xhr.onerror = () => reject(new Error('The upload was interrupted. Check your connection and try again.'))
    xhr.send(file)
  })
}

export function DocumentUploadField({ field, required, disabled, value, error, onChange }: {
  field:    FormField
  required: boolean
  disabled: boolean
  value:    string
  error:    string | undefined
  onChange: (id: string, val: string) => void
}) {
  const { slug, status } = useContext(DocumentUploadContext)
  const { getToken } = useAuth()
  const inputRef = useRef<HTMLInputElement>(null)
  const boxRef = useRef<HTMLDivElement>(null)
  const uid = useId()
  const [phase, setPhase] = useState<Phase>({ kind: 'idle' })

  // When the upload changes state (started, finished, failed), make sure its actions are not left
  // under the mobile checkout bar. `nearest` does nothing when the box is already fully in view, and
  // it never pulls the page away from a field the participant is typing in meanwhile.
  useEffect(() => {
    if (phase.kind === 'idle') return
    const active = document.activeElement
    if (active instanceof HTMLElement && active !== inputRef.current && active.matches('input, textarea, select, [contenteditable="true"]')) return
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    boxRef.current?.scrollIntoView({ block: 'nearest', behavior: reduce ? 'auto' : 'smooth' })
  }, [phase.kind])
  const cfg = fileFieldConfig(field)
  const rules = describeFileRules(cfg)
  const hintId = `${field.id}-hint`, errorId = `${field.id}-error`, statusId = `${uid}-status`
  const shell = { label: field.label, required, hintId, errorId, hint: [field.helperText, rules].filter(Boolean).join(' · '), error }

  if (status !== 'enabled') {
    return (
      <FieldShell {...shell} asSpan required={false} error={undefined}>
        <p className="rounded-[var(--radius-control)] border border-dashed border-border bg-muted/30 px-3.5 py-3 text-fs-sm text-muted-foreground">
          {status === 'checking' ? 'Checking document uploads…' : 'Document uploads are not available for this event. You can complete your registration without it.'}
        </p>
      </FieldShell>
    )
  }

  async function upload(file: File) {
    const check = checkDeclaredFile(cfg, file)
    if (!check.ok) { setPhase({ kind: 'error', message: check.error, file: null }); return }
    onChange(field.id, '')
    setPhase({ kind: 'uploading', name: file.name, size: file.size, progress: 0 })
    try {
      const token = await getToken().catch(() => null)
      const prep = await postJson<{ uploadId: string; uploadToken: string; uploadUrl: string; mimeType: string }>(
        '/api/registrations/uploads/prepare',
        { slug, fieldId: field.id, fileName: file.name, mimeType: check.mime, size: file.size }, token,
      )
      await putWithProgress(prep.uploadUrl, file, prep.mimeType, p => setPhase({ kind: 'uploading', name: file.name, size: file.size, progress: p }))
      setPhase({ kind: 'verifying', name: file.name, size: file.size })
      const done = await postJson<{ reference: string; fileName: string; size: number }>(
        '/api/registrations/uploads/complete', { slug, uploadId: prep.uploadId, uploadToken: prep.uploadToken }, null,
      )
      onChange(field.id, done.reference)
      setPhase({ kind: 'done', name: done.fileName, size: done.size })
    } catch (e) {
      setPhase({ kind: 'error', message: e instanceof Error ? e.message : 'The upload failed. Please try again.', file })
    }
  }

  function remove() {
    onChange(field.id, '')
    setPhase({ kind: 'idle' })
    if (inputRef.current) inputRef.current.value = ''
  }

  const attached = phase.kind === 'done' || (phase.kind === 'idle' && parseDocumentReference(value) !== null)
  const busy = phase.kind === 'uploading' || phase.kind === 'verifying'

  return (
    <FieldShell {...shell} htmlFor={field.id}>
      <input
        ref={inputRef} id={field.id} type="file" className="sr-only"
        accept={acceptAttribute(cfg)} disabled={disabled || busy}
        aria-required={required || undefined} aria-invalid={!!error}
        aria-describedby={[hintId, error ? errorId : null, statusId].filter(Boolean).join(' ')}
        onChange={e => { const f = e.target.files?.[0]; if (f) void upload(f) }}
      />
      <div
        ref={boxRef}
        className={cn(
          'flex flex-col gap-2 rounded-[var(--radius-control)] border bg-card px-3.5 py-3 sm:flex-row sm:items-center',
          CLEAR_MOBILE_BAR,
          error ? 'border-destructive/60' : 'border-border/80',
        )}
      >
        <div id={statusId} aria-live="polite" className="flex min-w-0 flex-1 items-center gap-2.5 text-fs-sm">
          {attached ? (
            <>
              <CheckCircle2 className="size-4 shrink-0 text-emerald-600" aria-hidden />
              <span className="min-w-0 truncate text-foreground">
                {phase.kind === 'done' ? phase.name : 'Document attached'}
                {phase.kind === 'done' && <span className="ml-1.5 text-muted-foreground">({formatFileSize(phase.size)})</span>}
              </span>
            </>
          ) : busy ? (
            <>
              <Loader2 className="size-4 shrink-0 animate-spin text-primary" aria-hidden />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-foreground">{phase.name} <span className="text-muted-foreground">({formatFileSize(phase.size)})</span></span>
                {phase.kind === 'uploading' ? (
                  <span className="mt-1 block h-1.5 w-full overflow-hidden rounded-full bg-muted" role="progressbar"
                    aria-label={`Uploading ${phase.name}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={phase.progress}>
                    <span className="block h-full rounded-full bg-primary transition-[width] duration-150" style={{ width: `${phase.progress}%` }} />
                  </span>
                ) : (
                  <span className="block text-fs-xs text-muted-foreground">Checking the file…</span>
                )}
              </span>
            </>
          ) : phase.kind === 'error' ? (
            <span role="alert" className="text-destructive">{phase.message}</span>
          ) : (
            <>
              <FileText className="size-4 shrink-0 text-muted-foreground" aria-hidden />
              <span className="text-muted-foreground">No file selected</span>
            </>
          )}
        </div>
        <div className="flex shrink-0 flex-wrap gap-2">
          {phase.kind === 'error' && phase.file && (
            <button type="button" onClick={() => void upload(phase.file!)} disabled={disabled}
              className={cn('inline-flex h-9 items-center gap-1.5 rounded-lg border border-border px-3 text-fs-xs font-semibold text-foreground hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40', CLEAR_MOBILE_BAR)}>
              <RotateCcw className="size-3.5" aria-hidden /> Try again
            </button>
          )}
          <button type="button" onClick={() => inputRef.current?.click()} disabled={disabled || busy}
            className={cn('inline-flex h-9 items-center gap-1.5 rounded-lg border border-primary/40 bg-primary/5 px-3 text-fs-xs font-semibold text-primary hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:cursor-not-allowed disabled:opacity-50', CLEAR_MOBILE_BAR)}>
            <Upload className="size-3.5" aria-hidden /> {attached ? 'Replace file' : 'Choose file'}
          </button>
          {attached && (
            <button type="button" onClick={remove} disabled={disabled}
              className={cn('inline-flex h-9 items-center gap-1.5 rounded-lg border border-border px-3 text-fs-xs font-semibold text-muted-foreground hover:bg-muted/50 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40', CLEAR_MOBILE_BAR)}
              aria-label={`Remove the file for ${field.label}`}>
              <Trash2 className="size-3.5" aria-hidden /> Remove
            </button>
          )}
        </div>
      </div>
    </FieldShell>
  )
}
