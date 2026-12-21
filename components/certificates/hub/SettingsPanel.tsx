'use client'

import { useEffect, useState } from 'react'
import { Loader2, Save, CheckCircle2 } from 'lucide-react'
import { CERTIFICATE_TYPE_LABELS, CERTIFICATE_TYPES } from '@/lib/certificates/constants'
import { Spinner, ErrorBox, Toggle, FieldLabel, selectCls, inputCls, btnPrimary } from './ui'
import type { CertApi } from './api'
import type { CertificateSettingsInput, SerializedCertificateTemplateDoc } from '@/lib/certificates/types'

const verLabels: Record<string, string> = {
  enabled: 'Public verification enabled', showParticipantName: 'Show participant name',
  showEventName: 'Show event name', showIssueDate: 'Show issue date', showCertificateType: 'Show certificate type',
}

export default function SettingsPanel({ api }: { api: CertApi }) {
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState<string | null>(null)
  const [form, setForm] = useState<CertificateSettingsInput | null>(null)
  const [templates, setTemplates] = useState<SerializedCertificateTemplateDoc[]>([])
  // The template that was active when the form was filled. An unchanged choice is not sent, so saving another setting
  // never undoes an activation made meanwhile in Templates.
  const [loadedTemplateId, setLoadedTemplateId] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)

  useEffect(() => {
    let on = true
    Promise.all([api.getSettings(), api.getTemplates()])
      .then(([s, t]) => {
        if (!on) return
        const current = s.settings ? stripMeta(s.settings) : s.defaults
        setForm(current)
        setLoadedTemplateId(current.activeTemplateId)
        setTemplates(t.templates)
      })
      .catch(e => on && setErr(e.message))
      .finally(() => on && setLoading(false))
    return () => { on = false }
  }, [api])

  function set<K extends keyof CertificateSettingsInput>(k: K, v: CertificateSettingsInput[K]) {
    setForm(f => f && { ...f, [k]: v }); setSaved(false)
  }

  async function save() {
    if (!form) return
    setSaving(true); setErr(null)
    const { activeTemplateId, ...rest } = form
    try {
      await api.putSettings(activeTemplateId === loadedTemplateId ? rest : form)
      setLoadedTemplateId(activeTemplateId); setSaved(true)
    }
    catch (e) { setErr(e instanceof Error ? e.message : 'Failed to save') }
    finally { setSaving(false) }
  }

  if (loading) return <Spinner />
  if (err && !form) return <ErrorBox message={err} />
  if (!form) return null

  return (
    <div className="max-w-2xl space-y-5">
      {/* Enable */}
      <Card>
        <Between>
          <div><p className="text-[14px] font-medium text-foreground">Enable Certificates</p><p className="text-[13px] text-muted-foreground">When off, no new certificates can be generated for this event. Certificates already issued stay available.</p></div>
          <Toggle label="Enable Certificates" checked={form.enabled} onChange={v => set('enabled', v)} />
        </Between>
      </Card>

      {form.enabled && <>
        {/* Default type + active template. Generation has no trigger: it starts only from Issue & Bulk or Check-in. */}
        <Card>
          <h3 className="mb-3 text-[14px] font-semibold text-foreground">Generation</h3>
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <FieldLabel>Default Certificate Type</FieldLabel>
              <select className={selectCls} value={form.defaultType} onChange={e => set('defaultType', e.target.value as CertificateSettingsInput['defaultType'])}>
                {CERTIFICATE_TYPES.map(t => <option key={t} value={t}>{CERTIFICATE_TYPE_LABELS[t]}</option>)}
              </select>
            </div>
            <div>
              <FieldLabel>Active Template</FieldLabel>
              <select className={selectCls} value={form.activeTemplateId ?? ''} onChange={e => set('activeTemplateId', e.target.value || null)}>
                <option value="">None selected</option>
                {templates.map(t => <option key={t.templateId} value={t.templateId}>{t.name} ({t.templateType.toUpperCase()})</option>)}
              </select>
            </div>
          </div>
          <p className="mt-3 text-[12px] text-muted-foreground">Certificates are generated only when you start it, from Issue &amp; Bulk or Check-in.</p>
        </Card>

        {/* Verification */}
        <Card>
          <h3 className="mb-3 text-[14px] font-semibold text-foreground">Public Verification</h3>
          <div className="space-y-3">
            {(Object.keys(verLabels) as (keyof CertificateSettingsInput['verification'])[]).map(k => (
              <Between key={k}>
                <span className="text-[14px] text-foreground">{verLabels[k]}</span>
                <Toggle label={verLabels[k]} checked={form.verification[k]} onChange={v => set('verification', { ...form.verification, [k]: v })} />
              </Between>
            ))}
          </div>
        </Card>

        {/* The email sent from Recipients (lib/certificates/email.ts). Generation never emails. */}
        <Card>
          <h3 className="text-[14px] font-semibold text-foreground">Certificate email</h3>
          <p className="mt-1 text-[13px] text-muted-foreground">The text of the email. Certificates are emailed only when you confirm a delivery in Recipients.</p>
          <div className="mt-4 space-y-3">
            <div><FieldLabel>Subject</FieldLabel><input className={inputCls} value={form.autoEmail.subject} onChange={e => set('autoEmail', { ...form.autoEmail, subject: e.target.value })} /></div>
            <div><FieldLabel>Message</FieldLabel><textarea rows={4} className={inputCls + ' h-auto py-2'} value={form.autoEmail.message} onChange={e => set('autoEmail', { ...form.autoEmail, message: e.target.value })} /></div>
            <p className="text-[12px] text-muted-foreground">Supports placeholders like {'{{participantName}}'}, {'{{eventName}}'}, {'{{certificateId}}'}.</p>
          </div>
        </Card>
      </>}

      {err && <ErrorBox message={err} />}
      <div className="flex items-center gap-3">
        <button type="button" className={btnPrimary} onClick={save} disabled={saving}>
          {saving ? <Loader2 className="size-4 animate-spin" /> : <Save className="size-4" />}{saving ? 'Saving…' : 'Save Settings'}
        </button>
        {saved && <span className="flex items-center gap-1.5 text-[14px] text-emerald-600"><CheckCircle2 className="size-4" /> Saved</span>}
      </div>
    </div>
  )
}

function Card({ children }: { children: React.ReactNode }) {
  return <div className="rounded-xl border border-border bg-card p-5">{children}</div>
}
function Between({ children }: { children: React.ReactNode }) {
  return <div className="flex items-center justify-between gap-4">{children}</div>
}

// Strip server-managed metadata into the editable input shape.
function stripMeta(s: NonNullable<Awaited<ReturnType<CertApi['getSettings']>>['settings']>): CertificateSettingsInput {
  return {
    enabled: s.enabled, defaultType: s.defaultType, trigger: s.trigger, activeTemplateId: s.activeTemplateId,
    verification: s.verification, autoEmail: s.autoEmail, download: s.download,
  }
}
