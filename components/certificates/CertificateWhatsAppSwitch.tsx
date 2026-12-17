'use client'

// The one-time "send certificate WhatsApp notification" switch of a "generate certificates" confirmation.
// Presentational. It can only restrict: when this event's certificate messages are off it cannot be switched on, and
// the server checks everything again.

import { PreferenceSwitch } from '@/components/communications/PreferenceSwitch'
import { CERTIFICATE_WHATSAPP_SWITCH, type CertificateWhatsAppState } from '@/lib/certificates/generationConfirm'

export function CertificateWhatsAppSwitch({ state, checked, disabled, onChange }: {
  state: CertificateWhatsAppState; checked: boolean; disabled?: boolean; onChange: (next: boolean) => void
}) {
  const off = state === 'off'
  return (
    <ul className="rounded-lg border border-border px-3">
      <PreferenceSwitch
        label={CERTIFICATE_WHATSAPP_SWITCH.label} description={CERTIFICATE_WHATSAPP_SWITCH.description}
        note={off ? CERTIFICATE_WHATSAPP_SWITCH.unavailable : undefined}
        checked={checked && !off} disabled={disabled || off} onChange={onChange}
      />
    </ul>
  )
}
