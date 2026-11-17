'use client'

// RD-STAFF-SEC-02 M3 — the idle-session guard for the GATE surfaces (/staff and /ops).
//
// Reuses the dashboard's session manager (lib/session/useSessionManager) and warning modal unchanged, with the
// gate's own policy (lib/session/gateSession): sign out after 8 hours idle, warn 5 minutes before, return to
// /staff/login, and treat activity in any tab of this browser as activity for all of them.
//
// It signs the operator out of Firebase — the session itself — it does not merely hide anything. It never
// touches the offline check-in queue: queued scans survive the timeout and replay at their operator's next
// session. It runs only while someone is signed in and never on a sign-in page, so it cannot loop.

import { usePathname } from 'next/navigation'
import { useAuth } from '@/components/auth/AuthProvider'
import { useSessionManager } from '@/lib/session/useSessionManager'
import { SessionWarningModal } from './SessionWarningModal'
import {
  GATE_IDLE_TIMEOUT_MS, GATE_WARN_BEFORE_MS, GATE_LOGIN_PATH, isGateGuardEnabled,
} from '@/lib/session/gateSession'

export function GateSessionGuard() {
  const { user } = useAuth()
  const pathname = usePathname()
  const enabled = isGateGuardEnabled(!!user, pathname)
  const { showWarning, countdown, onStaySignedIn, onLogout } = useSessionManager(enabled, {
    idleTimeoutMs:           GATE_IDLE_TIMEOUT_MS,
    warnBeforeMs:            GATE_WARN_BEFORE_MS,
    loginPath:               GATE_LOGIN_PATH,
    shareActivityAcrossTabs: true,
  })
  return (
    <SessionWarningModal
      open={showWarning}
      countdown={countdown}
      onStaySignedIn={onStaySignedIn}
      onLogout={onLogout}
    />
  )
}
