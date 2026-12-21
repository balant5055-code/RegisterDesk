// Can this template produce certificates? Asked on the server BEFORE a job or a single certificate is accepted, so a
// broken template is reported once, up front, instead of failing for every participant. Server-only.
//
//   templateDesignIssues   — the stored design alone (no I/O): elements, dimensions, variables, fonts, image slots.
//   checkTemplateForGeneration — that, plus loading the file and every placed image and rendering one trial certificate
//                            with the event's own details. Nothing is stored and no credit is involved.

import { analyzeCertificateLayout } from './qualityCheck'
import { validateLayout } from './validation'
import { PLACEHOLDERS, type PlaceholderContext } from './placeholders'
import { CertificateFontUnavailableError, CertificateTextError } from './certificateText'
import { CertificateImageError, renderCertificatePdf } from './render'
import { loadRenderAssets, missingPlacedImages, templateHasDesign, CertificateTemplateNotDesignedError } from './generate'
import { captureError } from '@/lib/monitoring/sentry'
import type { CertificateTemplateDoc } from './types'

export const TEMPLATE_INVALID_CODE = 'CERTIFICATE_TEMPLATE_INVALID'

/** Everything wrong with the stored design, in the organizer's words. Empty ⇒ nothing wrong found. */
export function templateDesignIssues(t: Pick<CertificateTemplateDoc, 'layout' | 'dimensions' | 'fileKey' | 'fileUrl'>): string[] {
  if (!templateHasDesign(t)) return [new CertificateTemplateNotDesignedError().message]
  const issues: string[] = []
  if (!t.fileKey && !t.fileUrl) issues.push('The template has no stored file. Upload the template again.')
  if (t.dimensions && !(t.dimensions.width > 0 && t.dimensions.height > 0)) issues.push('The template file has no usable page size. Upload the template again.')
  // Named problems first (unknown variable, missing image, unsupported font); the structural check catches the rest.
  const named = analyzeCertificateLayout(t.layout).filter(i => i.severity === 'error')
  issues.push(...new Set(named.map(i => `${i.problem} ${i.fix}`)))
  if (!named.length) {
    const shape = validateLayout(t.layout)
    if (!shape.ok) issues.push(`The saved design is not valid (${shape.error}). Open it in the builder and save it again.`)
  }
  return issues
}

function trialContext(event: PlaceholderContext): PlaceholderContext {
  return { ...Object.fromEntries(PLACEHOLDERS.map(p => [p.key, p.example])), ...Object.fromEntries(Object.entries(event).filter(([, v]) => v)) }
}

export type TemplateCheck = { ok: true } | { ok: false; error: string; issues: string[] }

/** `event` — the real event name, date, place and organizer, so text that cannot be printed is found here too. */
export async function checkTemplateForGeneration(template: CertificateTemplateDoc, event: PlaceholderContext = {}): Promise<TemplateCheck> {
  const refuse = (issues: string[]): TemplateCheck => ({ ok: false, issues, error: issues.join(' ') })
  const design = templateDesignIssues(template)
  if (design.length) return refuse(design)

  let loaded: Awaited<ReturnType<typeof loadRenderAssets>>
  try {
    loaded = await loadRenderAssets(template)
  } catch (err) {
    captureError(err, { scope: 'certificate_template_check', area: 'certificate', templateId: template.templateId })
    return refuse(['The template file could not be loaded. Try again, or upload the template again.'])
  }
  const missing = missingPlacedImages(template.layout, loaded.assets)
  if (missing.length) return refuse(missing.map(role => new CertificateImageError(role, 'missing').message))

  try {
    await renderCertificatePdf({
      templateBytes: loaded.templateBytes, templateType: template.templateType, dimensions: template.dimensions,
      context: trialContext(event), verifyUrl: 'https://example.com/verify/certificate/RDC-2026-SAMPLE',
      layout: template.layout ?? null, assets: loaded.assets,
    })
    return { ok: true }
  } catch (err) {
    if (err instanceof CertificateImageError || err instanceof CertificateTextError || err instanceof CertificateFontUnavailableError) return refuse([err.message])
    captureError(err, { scope: 'certificate_template_check', area: 'certificate', templateId: template.templateId })
    return refuse(['The template file could not be read. Export it again as a standard PDF, PNG or JPG and upload it.'])
  }
}
