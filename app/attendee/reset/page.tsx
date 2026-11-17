'use client'

// Attendee Auth Batch C — choose a new password (/attendee/reset?oobCode=…). Signed-out page (no portal shell).
//
// The link comes from the reset email (POST /api/attendee/auth/password-reset). The code in it is Firebase's own
// one-time, expiring reset code: Firebase checks it (verifyPasswordResetCode) and applies the new password
// (confirmPasswordReset) on the separate, in-memory 'rd-attendee' app — nothing here stores a token or a password.
//
// Two steps (lib/attendee/resetFlow):
//   1. APPLY  — Firebase sets the new password (the one-time code is used once, never again).
//   2. SECURE — this device signs in with the new password and the server ends EVERY other attendee session of the
//               account (Batch F epoch) before issuing this device's session. Only then is the reset reported done.
//      If step 2 fails, the page says the password changed but other devices are not yet signed out, and offers
//      Retry — which repeats step 2 only (never the code). The new password stays in memory only for that retry.
// A ref lock makes double clicks / repeated Enter harmless. The code is read from window.location inside an effect
// (no useSearchParams ⇒ no Suspense boundary) and is never logged.

import { useEffect, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { ATTENDEE_HOME } from '@/lib/attendee/nextPath'
import { resetCodeFromSearch } from '@/lib/attendee/passwordReset'
import { checkAttendeeResetCode, applyAttendeePasswordReset, secureAttendeeAfterReset } from '@/lib/attendee/passwordClient'
import { attendeePasswordProblem, ATTENDEE_PASSWORD_MIN } from '@/lib/attendee/passwordPolicy'
import { afterApply, afterSecure, canRetrySecure, canSubmitReset, RESET_FLOW_MESSAGES, type ResetView } from '@/lib/attendee/resetFlow'
import { AttendeeResetForm } from '@/components/attendee/AttendeeResetForm'

export default function AttendeeResetPasswordPage() {
  const router = useRouter()
  const [view,     setView]     = useState<ResetView>({ kind: 'checking' })
  const [password, setPassword] = useState('')
  const [confirm,  setConfirm]  = useState('')
  const [busy,     setBusy]     = useState(false)
  const lock = useRef(false)                 // synchronous guard: React state updates are async

  useEffect(() => {
    let cancelled = false
    const oobCode = resetCodeFromSearch(window.location.search)
    const t = setTimeout(() => {
      if (!oobCode) { setView({ kind: 'invalid', error: RESET_FLOW_MESSAGES.linkInvalid }); return }
      void checkAttendeeResetCode(oobCode).then(r => {
        if (cancelled) return
        setView(r.ok && r.email
          ? { kind: 'form', oobCode, email: r.email, error: null, uncertain: false }
          : { kind: 'invalid', error: r.ok ? RESET_FLOW_MESSAGES.linkInvalid : r.error })
      })
    }, 0)
    return () => { cancelled = true; clearTimeout(t) }
  }, [])

  useEffect(() => { if (view.kind === 'secured') router.replace(ATTENDEE_HOME) }, [view.kind, router])

  async function secure(from: Extract<ResetView, { kind: 'securing' }>, newPassword: string) {
    setView(from)
    const out = await secureAttendeeAfterReset(from.email, newPassword)
    const next = afterSecure(from, out)
    if (next.kind === 'secured' || next.kind === 'invalid') { setPassword(''); setConfirm('') }
    setView(next)
  }

  async function submit() {
    if (lock.current || !canSubmitReset(view, busy) || view.kind !== 'form') return
    const problem = attendeePasswordProblem(password)
    if (problem) { setView({ ...view, error: problem }); return }
    if (password !== confirm) { setView({ ...view, error: RESET_FLOW_MESSAGES.mismatch }); return }
    lock.current = true; setBusy(true)
    try {
      const next = afterApply(view, await applyAttendeePasswordReset(view.oobCode, password))
      if (next.kind === 'securing') await secure(next, password)
      else setView(next)
    } finally { lock.current = false; setBusy(false) }
  }

  async function retry() {
    if (lock.current || !canRetrySecure(view, busy) || view.kind !== 'secure_failed') return
    lock.current = true; setBusy(true)
    try {
      await secure({ kind: 'securing', oobCode: view.oobCode, email: view.email, probe: false }, password)
    } finally { lock.current = false; setBusy(false) }
  }

  return (
    <AttendeeResetForm
      view={view} password={password} confirm={confirm} busy={busy} minLength={ATTENDEE_PASSWORD_MIN}
      onPasswordChange={setPassword} onConfirmChange={setConfirm}
      onSubmit={() => void submit()} onRetry={() => void retry()}
    />
  )
}
