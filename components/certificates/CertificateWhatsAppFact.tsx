'use client'

// The WhatsApp line of a "generate certificates" confirmation, following the event's saved preference. Until it is
// known, or if it cannot be read, the conditional wording is shown, never a promise.

import { useEffect, useState } from 'react'
import { auth } from '@/lib/firebase/auth'
import { certificateWhatsAppFact, certificateWhatsAppState, type CertificateWhatsAppState } from '@/lib/certificates/generationConfirm'

export function CertificateWhatsAppFact({ eventId }: { eventId: string }) {
  const [state, setState] = useState<CertificateWhatsAppState>('unknown')
  useEffect(() => {
    let alive = true
    void (async () => {
      try {
        const token = await auth.currentUser?.getIdToken()
        const res = await fetch(`/api/organizer/events/${encodeURIComponent(eventId)}/whatsapp-preferences`, { headers: token ? { Authorization: `Bearer ${token}` } : {}, cache: 'no-store' })
        if (alive && res.ok) setState(certificateWhatsAppState(await res.json()))
      } catch { /* stays 'unknown' */ }
    })()
    return () => { alive = false }
  }, [eventId])
  return <>{certificateWhatsAppFact(state)}</>
}
