'use client'

// Account-wide WhatsApp alerts FROM RegisterDesk TO the organizer (free; never an attendee message, never an event
// preference). Owner-only: it lives in Settings and saves through /api/organizer/settings. Each switch saves by itself.

import { useState } from 'react'
import { auth } from '@/lib/firebase/auth'
import type { OrganizerAlert } from '@/lib/whatsapp/notificationPreferences'
import { PreferenceSwitch } from './PreferenceSwitch'

const ALERTS: { key: OrganizerAlert; label: string; description: string }[] = [
  { key: 'eventReview',      label: 'Event review updates', description: 'When an event is submitted, approved, rejected or needs changes.' },
  { key: 'settlements',      label: 'Settlements',          description: 'When a settlement is approved.' },
  { key: 'licencePurchases', label: 'Licence purchases',    description: 'When you buy a licence or capacity for an event.' },
  { key: 'walletRecharges',  label: 'Wallet recharges',     description: 'When money is added to your wallet.' },
  { key: 'capacityAlerts',   label: 'Capacity alerts',      description: 'When an event is filling up.' },
]

export function OrganizerWhatsAppAlerts({ initial }: { initial: Record<OrganizerAlert, boolean> }) {
  const [alerts, setAlerts] = useState(initial)
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null)

  async function change(key: OrganizerAlert, label: string, next: boolean) {
    if (saving) return                                   // one at a time; the switch is not disabled, so it keeps keyboard focus
    setSaving(true); setNotice(null)
    try {
      const token = await auth.currentUser?.getIdToken()
      const res = await fetch('/api/organizer/settings', {
        method: 'PATCH', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify({ section: 'whatsappAlerts', data: { [key]: next } }),
      })
      const body = await res.json().catch(() => null) as { whatsappAlerts?: Record<OrganizerAlert, boolean>; error?: string } | null
      if (!res.ok || !body?.whatsappAlerts) throw new Error(body?.error ?? 'Try again.')
      setAlerts(body.whatsappAlerts)
      setNotice({ ok: true, text: `Saved: ${label} is ${next ? 'on' : 'off'}.` })
    } catch (e) {
      setNotice({ ok: false, text: `Not saved. ${e instanceof Error ? e.message : 'Try again.'}` })
    } finally { setSaving(false) }
  }

  return (
    <div>
      <ul className="divide-y divide-border">
        {ALERTS.map(a => (
          <PreferenceSwitch key={a.key} label={a.label} description={a.description} checked={alerts[a.key]}
            onChange={next => void change(a.key, a.label, next)} />
        ))}
      </ul>
      <p role="status" className={`min-h-5 pt-1 text-fs-sm font-medium ${notice?.ok === false ? 'text-destructive' : 'text-foreground'}`}>{notice?.text}</p>
    </div>
  )
}
