// POST /api/organizer/events/[eventId]/certificates/templates/[templateId]/preview
//
// Renders a SAMPLE certificate PDF for the builder using the Phase 10A renderer,
// so the preview is byte-for-byte what issuance produces. Body may contain an
// optional `layout` to preview UNSAVED changes; otherwise the template's saved
// layout (or the default layout) is used. `name` prints another participant name (a long or non-Latin one) and
// `event: true` prints this event's own details instead of the sample ones. `versionId` asks for that design version only:
// 409 when the template is no longer in it, so what is shown is what is approved. Returns application/pdf; nothing is stored,
// no certificate is made and no credit is used.
//
// Security: auth + the template must belong to the caller and this event.

import { NextRequest, NextResponse } from 'next/server'
import { authorizeWorkspace }        from '@/lib/team/workspace'
import { getTemplateById }           from '@/lib/certificates/firestore'
import {
  loadRenderAssets, templateHasDesign, CertificateTemplateNotDesignedError,
} from '@/lib/certificates/generate'
import { renderCertificatePdf, CertificateImageError } from '@/lib/certificates/render'
import { CertificateTextError }      from '@/lib/certificates/certificateText'
import { DESIGN_NOT_APPROVED_CODE, REPLACEMENT_DESIGN_CHANGED_MESSAGE } from '@/lib/certificates/eligibility'
import { templateVersionId }         from '@/lib/certificates/templateVersions'
import { validateLayout }            from '@/lib/certificates/validation'
import { loadEventContext }          from '@/lib/certificates/jobs'
import { PLACEHOLDERS }              from '@/lib/certificates/placeholders'
import { APP_URL }                   from '@/lib/env'
import type { PlaceholderContext }   from '@/lib/certificates/placeholders'
import type { CertificateLayout }    from '@/lib/certificates/types'

type Params = { params: Promise<{ eventId: string; templateId: string }> }

async function authUid(req: NextRequest): Promise<{ uid: string } | { error: NextResponse }> {
  const authz = await authorizeWorkspace(req, 'certificates')
  if (!authz.ok) return { error: NextResponse.json({ error: authz.error }, { status: authz.status }) }
  return { uid: authz.workspaceUid }
}

function sampleContext(): PlaceholderContext {
  const ctx: PlaceholderContext = {}
  for (const p of PLACEHOLDERS) ctx[p.key] = p.example
  return ctx
}

export async function POST(req: NextRequest, { params }: Params): Promise<NextResponse> {
  const { eventId, templateId } = await params
  const auth = await authUid(req)
  if ('error' in auth) return auth.error

  const template = await getTemplateById(templateId)
  if (!template || template.eventId !== eventId || template.organizerUid !== auth.uid) {
    return NextResponse.json({ error: 'Template not found' }, { status: 404 })
  }

  // Optional unsaved layout in the body; else use the saved layout (may be undefined).
  let layout: CertificateLayout | null = template.layout ?? null
  const raw = await req.json().catch(() => null)
  if (raw && typeof raw === 'object' && 'layout' in raw && (raw as { layout: unknown }).layout != null) {
    const parsed = validateLayout((raw as { layout: unknown }).layout)
    if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 })
    layout = parsed.value
  }

  const opts = (raw ?? {}) as { name?: unknown; event?: unknown; versionId?: unknown }
  if (typeof opts.versionId === 'string' && opts.versionId !== templateVersionId(templateId, template)) {
    return NextResponse.json({ error: REPLACEMENT_DESIGN_CHANGED_MESSAGE, code: DESIGN_NOT_APPROVED_CODE }, { status: 409 })
  }
  const context = sampleContext()
  if (opts.event === true) {
    const loaded = await loadEventContext(auth.uid, eventId)
    if (loaded.ok) {
      const { eventName, eventDate, eventLocation, organizerName } = loaded.ctx
      Object.assign(context, Object.fromEntries(Object.entries({ eventName, eventDate, eventLocation, organizerName }).filter(([, v]) => v)))
    }
  }
  if (typeof opts.name === 'string' && opts.name.trim()) context.participantName = opts.name.trim().slice(0, 120)

  // RD-CERT-2E — the same rule issuance enforces. A preview of an undesigned template used to
  // render the built-in default design, which is precisely how the phantom participant name
  // looked legitimate: the organizer saw it in preview and assumed the template produced it.
  // Refusing here keeps preview an honest picture of what would actually be issued.
  if (!templateHasDesign({ layout: layout ?? undefined })) {
    return NextResponse.json(
      { error: new CertificateTemplateNotDesignedError().message },
      { status: 422 },
    )
  }

  try {
    const { templateBytes, assets } = await loadRenderAssets(template, layout)
    const pdfBytes = await renderCertificatePdf({
      templateBytes,
      templateType: template.templateType,
      dimensions:   template.dimensions,
      context,
      verifyUrl:    `${APP_URL}/verify/certificate/RDC-2026-SAMPLE`,
      layout,
      assets,
    })

    return new NextResponse(Buffer.from(pdfBytes), {
      status: 200,
      headers: {
        'Content-Type':        'application/pdf',
        'Content-Disposition': 'inline; filename="certificate-preview.pdf"',
        'Cache-Control':       'no-store',
      },
    })
  } catch (err) {
    // The same refusals generation makes, so the preview never looks better than the result.
    if (err instanceof CertificateImageError || err instanceof CertificateTextError) {
      return NextResponse.json({ error: err.message }, { status: 422 })
    }
    console.error('[certificates/preview]', err)
    return NextResponse.json({ error: 'Preview generation failed' }, { status: 500 })
  }
}
