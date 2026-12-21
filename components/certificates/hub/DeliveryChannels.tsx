'use client'

// The event's two delivery switches. On means the channel MAY be used when the organizer confirms a delivery; neither
// switch ever sends anything.

import { useCallback, useEffect, useState } from 'react'
import { Loader2, Mail, MessageCircle } from 'lucide-react'
import { CHANNEL_LABEL, DELIVERY_CHANNELS, type DeliveryChannel, type DeliveryChannelsStatus } from '@/lib/certificates/delivery'
import { ErrorBox, Toggle } from './ui'
import { num } from './DeliverDialog'
import type { CertApi } from './api'

const ICON = { email: Mail, whatsapp: MessageCircle } as const

export function DeliveryChannels({ api }: { api: CertApi }) {
  const [channels, setChannels] = useState<DeliveryChannelsStatus | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [saving, setSaving] = useState<DeliveryChannel | null>(null)
  const load = useCallback(() => api.getDelivery().then(r => setChannels(r.channels)), [api])
  useEffect(() => { load().catch(e => setErr(e instanceof Error ? e.message : 'The delivery settings could not be loaded.')) }, [load])

  async function toggle(channel: DeliveryChannel, on: boolean) {
    if (saving) return
    setSaving(channel); setErr(null)
    try {
      await (channel === 'email' ? api.patchSettings({ delivery: { email: on } }) : api.setCertificateWhatsApp(on))
      await load()
    } catch (e) { setErr(e instanceof Error ? e.message : 'The switch could not be saved.') }
    finally { setSaving(null) }
  }

  return (
    <section aria-label="Delivery channels" className="rounded-xl border border-border bg-card">
      <div className="divide-y divide-border sm:grid sm:grid-cols-2 sm:divide-x sm:divide-y-0">
        {DELIVERY_CHANNELS.map(channel => {
          const Icon = ICON[channel], s = channels?.[channel]
          const left = channel === 'whatsapp' ? channels?.whatsapp.remaining : null
          return (
            <div key={channel} className="flex items-start gap-3 px-4 py-3.5">
              <Icon className="mt-0.5 size-4 shrink-0 text-primary" aria-hidden />
              <div className="min-w-0 flex-1">
                <p className="text-[13.5px] font-semibold text-foreground">{CHANNEL_LABEL[channel]} delivery</p>
                <p className="mt-0.5 text-[12.5px] leading-relaxed text-muted-foreground">
                  {!s ? (err ? 'Not available.' : 'Checking…') : !s.on ? 'Off. Not used for certificates.' : s.problem ? s.problem
                    : `Available when you deliver.${typeof left === 'number' ? ` ${num(left)} messages left.` : ''}`}
                </p>
              </div>
              {saving === channel ? <Loader2 className="mt-1 size-4 animate-spin text-muted-foreground" aria-label="Saving" />
                : s && <Toggle checked={s.on} label={`${CHANNEL_LABEL[channel]} delivery`} onChange={on => void toggle(channel, on)} />}
            </div>
          )
        })}
      </div>
      <p className="border-t border-border px-4 py-2 text-[12px] text-muted-foreground">Switching a channel on does not send anything. You confirm every delivery.</p>
      {err && <div role="alert" className="px-4 pb-3"><ErrorBox message={err} /></div>}
    </section>
  )
}
