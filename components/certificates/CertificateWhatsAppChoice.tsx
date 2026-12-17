'use client'

// The Check-in screen's one-time WhatsApp choice: the switch and the facts under it. It starts off every time the
// confirmation opens, belongs to that one request, and the browser saves it nowhere. The event's setting is read here;
// until it is known, or if it cannot be read, the conditional wording is shown, never a promise.

import { useEffect, useState } from 'react'
import { auth } from '@/lib/firebase/auth'
import { CHECKIN_GENERATION_FACTS, certificateWhatsAppFact, certificateWhatsAppState, type CertificateWhatsAppState } from '@/lib/certificates/generationConfirm'
import { CertificateWhatsAppSwitch } from './CertificateWhatsAppSwitch'

export function CertificateWhatsAppChoice({ eventId, onChange }: { eventId: string; onChange: (send: boolean) => void }) {
  const [state, setState] = useState<CertificateWhatsAppState>('unknown')
  const [send, setSend] = useState(false)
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
  return (
    <div className="mt-3 space-y-3">
      <CertificateWhatsAppSwitch state={state} checked={send} onChange={next => { setSend(next); onChange(next) }} />
      <ul className="list-disc space-y-1.5 pl-5 text-[13px] leading-relaxed">
        {[certificateWhatsAppFact(state, send), ...CHECKIN_GENERATION_FACTS].map(fact => <li key={fact}>{fact}</li>)}
      </ul>
    </div>
  )
}
