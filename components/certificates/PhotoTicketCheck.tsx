'use client'

// Asks for the ticket code before the photo part of a certificate opens. Only the photo: the certificate itself is
// downloaded without it. The code is sent once and kept nowhere.

import { useId, useState } from 'react'
import { Camera, Loader2 } from 'lucide-react'
import { attendeeLoginHref } from '@/lib/attendee/nextPath'
import { cn } from '@/lib/utils/cn'

const linkCls = 'font-semibold text-primary underline underline-offset-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40'

export function PhotoTicketCheck({ codeAllowed, onSubmit }: {
  /** False when the design prints the code, so it proves nothing: only signing in is offered. */
  codeAllowed: boolean
  /** Resolves to a message when the code was not accepted. */
  onSubmit: (code: string) => Promise<string | null>
}) {
  const id = useId()
  const [code,  setCode]  = useState('')
  const [busy,  setBusy]  = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    if (busy || !code.trim()) return
    setBusy(true); setError(null)
    const refused = await onSubmit(code.trim())
    // Accepted: the parent replaces this form.
    if (refused) { setError(refused); setBusy(false) }
  }

  const signIn = (
    // A new tab, so the search results on this page are not lost.
    <a href={attendeeLoginHref('/attendee/certificates')} target="_blank" rel="noopener" className={linkCls}>sign in to your attendee account</a>
  )

  return (
    <section>
      <h2 className="text-fs-md font-bold text-foreground">
        Your photo on this certificate <span className="font-medium text-muted-foreground">(optional)</span>
      </h2>
      {codeAllowed ? (
        <>
          <p className="mt-1 text-fs-sm leading-relaxed text-muted-foreground">
            Enter your ticket code to add, change or remove your photo. If you already added one, it appears on the
            certificate after you enter the code. You can download the certificate without a photo at any time.
          </p>
          <form onSubmit={submit} autoComplete="off" className="mt-4">
            <label htmlFor={id} className="mb-1.5 block text-fs-sm font-semibold text-foreground">Ticket code</label>
            <div className="flex flex-col gap-2 sm:flex-row">
              <input
                id={id}
                value={code}
                onChange={e => setCode(e.target.value)}
                disabled={busy}
                placeholder="RD-XXXXXXXX"
                maxLength={64}
                autoCapitalize="characters"
                autoCorrect="off"
                spellCheck={false}
                aria-invalid={!!error}
                aria-describedby={`${id}-help`}
                className="h-11 w-full min-w-0 shrink-0 rounded-xl sm:w-auto sm:flex-1 border border-border bg-card px-4 font-mono text-fs-base uppercase text-foreground placeholder:text-muted-foreground/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:opacity-60"
              />
              <button
                type="submit"
                disabled={busy || !code.trim()}
                className="inline-flex h-11 items-center justify-center gap-2 rounded-xl border border-border bg-card px-4 text-fs-sm font-semibold text-foreground transition-colors hover:bg-muted/40 disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
              >
                {busy ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <Camera className="size-4" aria-hidden />}
                {busy ? 'Checking…' : 'Continue'}
              </button>
            </div>
          </form>
          {error && <p role="alert" className="mt-2 text-fs-sm font-medium text-destructive">{error}</p>}
          <p id={`${id}-help`} className={cn('text-fs-xs leading-relaxed text-muted-foreground', error ? 'mt-1' : 'mt-2')}>
            The code is on your ticket. No ticket to hand? You can {signIn} instead, then search here again.
          </p>
        </>
      ) : (
        <p className="mt-1 text-fs-sm leading-relaxed text-muted-foreground">
          To add, change or remove your photo, {signIn}, then search here again. You can download the certificate without a
          photo at any time.
        </p>
      )}
    </section>
  )
}
