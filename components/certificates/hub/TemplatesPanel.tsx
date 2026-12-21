'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { Upload, Loader2, Pencil, Trash2, CheckCircle2, PenSquare, FileText, Copy, Star, LayoutTemplate } from 'lucide-react'
import { putToSignedUrl } from '@/features/media-studio/utils/browserImage'
import { optimizeTemplateUpload } from '@/lib/certificates/templateRaster'
import { cn } from '@/lib/utils/cn'
import { useConfirm } from '@/components/ui/ConfirmDialog'
import { Spinner, ErrorBox, Badge, btnGhost } from './ui'
import GlobalTemplatesModal from './GlobalTemplatesModal'
import { ActivateTemplateDialog } from './LifecycleDialogs'
import { useToast } from '@/components/ui/Toast'
import type { CertApi } from './api'
import type { SerializedCertificateTemplateDoc, TemplateType } from '@/lib/certificates/types'

// GA-8 P1-3: the Global Template Library has no admin publishing surface in v1.0, so
// the organizer catalog is always empty. Rather than advertise a dead "Start from
// Library" flow, it is withheld from v1.0. Flip to true once an admin can publish
// global templates (the organizer import path + modal are already wired).
const GLOBAL_TEMPLATE_LIBRARY_ENABLED = false

function typeFromFile(file: File): TemplateType | null {
  const n = file.name.toLowerCase()
  if (file.type === 'application/pdf' || n.endsWith('.pdf')) return 'pdf'
  if (file.type === 'image/png' || n.endsWith('.png')) return 'png'
  if (file.type === 'image/jpeg' || n.endsWith('.jpg') || n.endsWith('.jpeg')) return 'jpg'
  return null
}

export default function TemplatesPanel({ api, eventId }: { api: CertApi; eventId: string }) {
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState<string | null>(null)
  const [templates, setTemplates] = useState<SerializedCertificateTemplateDoc[]>([])
  const [uploading, setUploading] = useState(false)
  const [busyId, setBusyId] = useState<string | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)
  const [showLibrary, setShowLibrary] = useState(false)
  const [activating, setActivating] = useState<SerializedCertificateTemplateDoc | null>(null)
  const { confirm, prompt } = useConfirm()
  const { showToast } = useToast()

  const load = useCallback(() => {
    setErr(null)
    return api.getTemplates().then(r => setTemplates(r.templates)).catch(e => setErr(e.message))
  }, [api])

  useEffect(() => { load().finally(() => setLoading(false)) }, [load])

  async function onFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    const picked = typeFromFile(file)
    if (!picked) { setErr('Unsupported file. Upload a PDF, PNG, or JPG.'); return }
    setUploading(true); setErr(null)
    try {
      // RD-CERT-TPL-SIZE — flatten an OPAQUE PNG to JPEG once, here, before it is stored.
      // pdf-lib re-encodes PNG as a raw Flate bitmap but passes JPEG through untouched, so
      // this is the difference between an 8 MB certificate and a few hundred KB — at the same
      // 3508×2480 resolution. A transparent PNG is returned untouched; so is a PDF or JPEG.
      const optimized = await optimizeTemplateUpload(file, picked)
      const upload       = optimized.file
      const templateType = optimized.templateType

      // The prepare call is made with the FINAL name and type, so the signed PUT's content
      // type, the object key's extension and the stored templateType all describe the same
      // bytes. Preparing before converting would sign a PUT for the wrong content type.
      const prep = await api.prepareTemplate({ fileName: upload.name, templateType })
      if (upload.size > prep.maxBytes) {
        throw new Error(`This ${templateType.toUpperCase()} is larger than the ${Math.round(prep.maxBytes / (1024 * 1024))} MB limit.`)
      }
      // Reuses the platform's hardened signed-url PUT rather than a bare fetch: it carries
      // the upload timeout, which matters because a stalled 25 MB PUT would otherwise leave
      // the organizer on a spinner with no way out.
      await putToSignedUrl(prep.uploadUrl, upload, prep.mimeType)

      await api.createTemplate({
        name: file.name.replace(/\.[^.]+$/, ''), templateType,
        fileKey: prep.fileKey, fileName: upload.name,
      })
      await load()
    } catch (e2) {
      setErr(e2 instanceof Error ? e2.message : 'Upload failed')
    } finally { setUploading(false) }
  }

  async function act(id: string, fn: () => Promise<unknown>) {
    setBusyId(id); setErr(null)
    try { await fn(); await load() }
    catch (e) { setErr(e instanceof Error ? e.message : 'Action failed') }
    finally { setBusyId(null) }
  }

  if (loading) return <Spinner />

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="min-w-[200px] flex-1 text-[13px] text-muted-foreground">{GLOBAL_TEMPLATE_LIBRARY_ENABLED ? 'Start from the template library or upload your own (PDF, PNG, or JPG), then design it in the builder.' : 'Upload your own template (PDF, PNG, or JPG), then design it in the builder.'} One template can be active at a time.</p>
        <div className="flex shrink-0 items-center gap-2">
          {GLOBAL_TEMPLATE_LIBRARY_ENABLED && (
            <button type="button" className={btnGhost} onClick={() => setShowLibrary(true)}>
              <LayoutTemplate className="size-4" /> Start from Library
            </button>
          )}
          <button type="button" className="flex items-center gap-2 rounded-xl bg-primary px-4 py-2 text-[14px] font-semibold text-white hover:opacity-90 disabled:opacity-60" disabled={uploading} onClick={() => fileRef.current?.click()}>
            {uploading ? <Loader2 className="size-4 animate-spin" /> : <Upload className="size-4" />}{uploading ? 'Uploading…' : 'Upload Template'}
          </button>
        </div>
        <input ref={fileRef} type="file" accept="application/pdf,image/png,image/jpeg" className="hidden" onChange={onFile} />
      </div>

      {GLOBAL_TEMPLATE_LIBRARY_ENABLED && (
        <GlobalTemplatesModal api={api} open={showLibrary} onClose={() => setShowLibrary(false)} onImported={name => { showToast(`Imported "${name}" — customise it in the builder.`, 'success'); void load() }} />
      )}

      {err && <ErrorBox message={err} />}

      {templates.length === 0 ? (
        <div className="flex flex-col items-center justify-center gap-2 rounded-2xl border border-dashed border-border py-14 text-center">
          <FileText className="size-8 text-muted-foreground/40" />
          <p className="text-[14px] font-medium text-foreground">No templates yet</p>
          <p className="text-[13px] text-muted-foreground">Upload a PDF, PNG, or JPG to get started.</p>
        </div>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {templates.map(t => (
            <div key={t.templateId} className={cn('rounded-xl border bg-card p-4', t.isActive ? 'border-primary' : 'border-border')}>
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    {t.favorite && <Star className="size-3.5 shrink-0 fill-amber-400 text-amber-400" aria-label="Favorite" />}
                    <p className="truncate text-[14px] font-semibold text-foreground">{t.name}</p>
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-1.5">
                    <Badge tone="gray">{t.templateType.toUpperCase()}</Badge>
                    {t.isActive && <Badge tone="green">Active</Badge>}
                    {t.status === 'draft' && <Badge tone="amber">Draft</Badge>}
                    {t.status === 'archived' && <Badge tone="gray">Archived</Badge>}
                    {t.category && <Badge tone="blue">{t.category}</Badge>}
                  </div>
                </div>
              </div>
              {t.dimensions && <p className="mt-2 text-[12px] text-muted-foreground">{t.dimensions.width}×{t.dimensions.height} {t.dimensions.unit}{t.pageCount ? ` · ${t.pageCount}p` : ''}{(t.usageCount ?? 0) > 0 ? ` · used ${t.usageCount}×` : ''}</p>}

              <div className="mt-3 flex flex-wrap gap-1.5">
                <Link href={`/dashboard/events/${eventId}/certificates/builder/${t.templateId}`} className={btnGhost}><PenSquare className="size-3.5" /> Builder</Link>
                {!t.isActive && (
                  <button type="button" className={btnGhost} disabled={busyId === t.templateId} onClick={() => setActivating(t)}>
                    <CheckCircle2 className="size-3.5" /> Activate
                  </button>
                )}
                <button type="button" className={btnGhost} title={t.favorite ? 'Unfavorite' : 'Favorite'} disabled={busyId === t.templateId} onClick={() => act(t.templateId, () => api.patchTemplateMeta(t.templateId, { favorite: !t.favorite }))}>
                  <Star className={cn('size-3.5', t.favorite && 'fill-amber-400 text-amber-400')} />
                </button>
                <button type="button" className={btnGhost} disabled={busyId === t.templateId} onClick={() => act(t.templateId, () => api.duplicateTemplate(t.templateId))}>
                  <Copy className="size-3.5" /> Duplicate
                </button>
                <button type="button" className={btnGhost} disabled={busyId === t.templateId} onClick={async () => {
                  const name = (await prompt({ message: 'Rename template', defaultValue: t.name }))?.trim()
                  if (name) act(t.templateId, () => api.patchTemplate(t.templateId, { name }))
                }}><Pencil className="size-3.5" /> Rename</button>
                <button type="button" className={cn(btnGhost, 'text-red-600 hover:bg-red-50')} disabled={busyId === t.templateId} onClick={async () => {
                  if (await confirm({ message: `Delete "${t.name}"? This cannot be undone. A template that certificates were issued with cannot be deleted.`, tone: 'danger' })) act(t.templateId, () => api.deleteTemplate(t.templateId))
                }}><Trash2 className="size-3.5" /> Delete</button>
              </div>
            </div>
          ))}
        </div>
      )}

      {activating && (
        <ActivateTemplateDialog
          name={activating.name} onClose={() => setActivating(null)}
          onConfirm={() => api.patchTemplate(activating.templateId, { isActive: true }).then(() => { setActivating(null); return load() })}
        />
      )}
    </div>
  )
}
