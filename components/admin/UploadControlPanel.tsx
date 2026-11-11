'use client'

// RD-B5 Task 7 — the Super Admin File Uploads switch. Effective immediately (no deploy for the upload
// API routes; browser uploads into Firebase Storage follow once storage.rules is deployed). Each change
// asks for a reason and is audited by the server (PUT /api/admin/settings/uploads). Turning uploads off
// never deletes, changes or hides an existing file, and never stops platform-generated files.

import { useEffect, useState } from 'react'
import { auth } from '@/lib/firebase/auth'
import { cn } from '@/lib/utils/cn'
import { useConfirm } from '@/components/ui'

interface Loaded { enabled: boolean; status: 'enabled' | 'disabled' | 'unreadable' }

/** What the panel controls. The default is the general File Uploads switch (RD-B5 Task 7). */
export interface UploadSwitchCopy {
  endpoint: string
  id:       string
  title:    string
  summary:  string
  onPrompt:  string
  offPrompt: string
}

const GENERAL_UPLOADS: UploadSwitchCopy = {
  endpoint: '/api/admin/settings/uploads',
  id:       'upload-control',
  title:    'File uploads',
  summary:  'Off = new organizer and attendee uploads are refused by the server. Existing files and generated documents are never affected.',
  onPrompt: 'Organizers and attendees will be able to upload files again immediately. Reason (5–500 characters):',
  offPrompt: 'New organizer and attendee uploads (event images, branding, Media Studio photos, certificate templates and photos) will be refused. Existing files stay available, and generated certificates, badges and exports keep working. Reason (5–500 characters):',
}

/** RD-REG-DOCS-01 — the platform-wide Participant Registration File Uploads switch (control 1 of 3). */
export const PARTICIPANT_UPLOADS_SWITCH: UploadSwitchCopy = {
  endpoint: '/api/admin/settings/participant-uploads',
  id:       'participant-upload-control',
  title:    'Participant registration file uploads',
  summary:  'Off = no participant can upload a document on any registration form. On = allowed only for events you enable on their Event 360 page and whose organizer turns it on. Documents already attached stay available.',
  onPrompt: 'Participants may upload documents again on events that are enabled for it and whose organizer allows it. Reason (5–500 characters):',
  offPrompt: 'Participant document uploads will be refused on every event. Documents already attached stay available to organizers, and each event’s settings are kept. Reason (5–500 characters):',
}

async function headers(): Promise<Record<string, string> | null> {
  const u = auth.currentUser
  return u ? { authorization: `Bearer ${await u.getIdToken()}`, 'content-type': 'application/json' } : null
}

async function fetchSettings(endpoint: string): Promise<Loaded | null | 'signed_out'> {
  const h = await headers()
  if (!h) return 'signed_out'
  const res = await fetch(endpoint, { headers: h, cache: 'no-store' }).catch(() => null)
  return res?.ok ? await res.json() as Loaded : null
}

export function UploadControlPanel({ copy = GENERAL_UPLOADS }: { copy?: UploadSwitchCopy } = {}) {
  const { prompt } = useConfirm()
  const [data, setData] = useState<Loaded | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let alive = true
    void fetchSettings(copy.endpoint).then(r => {
      if (!alive || r === 'signed_out') return
      if (r) setData(r)
      else setError('The upload setting could not be loaded.')
    })
    return () => { alive = false }
  }, [copy.endpoint])

  async function toggle(next: boolean) {
    const reason = (await prompt({
      title: next ? `Turn ${copy.title.toLowerCase()} on?` : `Turn ${copy.title.toLowerCase()} off?`,
      message: next ? copy.onPrompt : copy.offPrompt,
      required: true, confirmLabel: next ? 'Turn on' : 'Turn off', tone: next ? 'default' : 'danger',
    }))?.trim()
    if (!reason) return
    const h = await headers()
    if (!h) return
    setBusy(true); setError(null)
    try {
      const res = await fetch(copy.endpoint, { method: 'PUT', headers: h, body: JSON.stringify({ enabled: next, reason }) })
      const json = await res.json().catch(() => ({})) as { error?: string }
      if (!res.ok) throw new Error(json.error ?? `Request failed (${res.status})`)
      const r = await fetchSettings(copy.endpoint)
      if (r && r !== 'signed_out') setData(r)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save the change.')
    } finally {
      setBusy(false)
    }
  }

  const on = data?.enabled === true
  return (
    <section aria-labelledby={`${copy.id}-heading`} className="rounded-lg border border-border bg-card px-4 py-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <p id={`${copy.id}-heading`} className="text-[13.5px] font-semibold text-foreground">{copy.title}</p>
          <p className="text-[12.5px] text-muted-foreground">{copy.summary}</p>
        </div>
        {data && (
          <button
            type="button" role="switch" aria-checked={on} aria-label={`${copy.title}: ${on ? 'on' : 'off'}`}
            disabled={busy}
            onClick={() => void toggle(!on)}
            className={cn('shrink-0 rounded-full px-3 py-1 text-[11.5px] font-semibold ring-1 disabled:opacity-50',
              on ? 'bg-primary text-primary-foreground ring-primary' : 'bg-muted/40 text-muted-foreground ring-border')}
          >
            {busy ? 'Saving…' : on ? 'On' : 'Off'}
          </button>
        )}
      </div>
      {data?.status === 'unreadable' && (
        <p role="alert" className="mt-2 text-[12.5px] text-destructive">
          The setting could not be read, so uploads are currently refused (fail-safe). Saving a value repairs it.
        </p>
      )}
      {error && <p role="alert" className="mt-2 text-[12.5px] text-destructive">{error}</p>}
    </section>
  )
}
