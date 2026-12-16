// RD-SEO-8F.2 — image dimensions (SEO-32), display-font decision (SEO-36), image-format decision (SEO-38).
// Pure functions are tested directly; renderers are rendered to static markup; wiring is pinned at the source.

import { describe, it, expect, vi } from 'vitest'
import { readFileSync, existsSync } from 'node:fs'
import path from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import { sanitizeImageDimensions, assetDimensions, imageDimensionAttrs, MAX_IMAGE_DIMENSION } from '@/lib/media/imageDimensions'

vi.mock('@/lib/firebase/admin', () => ({ adminDb: {}, adminAuth: {} }))

const src = (p: string) => readFileSync(path.join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')
const IMG = 'https://firebasestorage.googleapis.com/v0/b/x/o/banner.jpg'

// ═══ SEO-32 ══════════════════════════════════════════════════════════════════════════════════════════════════════════

describe('SEO-32 · dimension validation', () => {
  it('a valid pair of positive integers is kept', () => {
    expect(sanitizeImageDimensions(1600, 900)).toEqual({ width: 1600, height: 900 })
    expect(sanitizeImageDimensions(1, 1)).toEqual({ width: 1, height: 1 })
    expect(sanitizeImageDimensions(MAX_IMAGE_DIMENSION, 512)).toEqual({ width: MAX_IMAGE_DIMENSION, height: 512 })
  })
  it('missing, zero, negative, fractional, string, NaN, infinite, oversized or half-present → unknown (null)', () => {
    const bad: Array<[unknown, unknown]> = [
      [undefined, undefined], [null, null], [1600, undefined], [undefined, 900], [0, 900], [1600, 0], [-5, 900],
      [1600.5, 900], ['1600', '900'], [1600, '900'], [NaN, 900], [Infinity, 900], [MAX_IMAGE_DIMENSION + 1, 900], [{}, []],
    ]
    for (const [w, h] of bad) expect(sanitizeImageDimensions(w, h), `${String(w)} x ${String(h)}`).toBeNull()
  })
  it('legacy media objects (no size) and malformed objects read as unknown', () => {
    expect(assetDimensions({ source: 'url', value: IMG })).toBeNull()                       // legacy upload
    expect(assetDimensions({ source: 'url', value: IMG, width: -5, height: '909' })).toBeNull()
    expect(assetDimensions(null)).toBeNull()
    expect(assetDimensions('https://x/y.jpg')).toBeNull()
    expect(assetDimensions({ value: IMG, width: 1731, height: 909 })).toEqual({ width: 1731, height: 909 })
  })
  it('render attributes: known → width/height; unknown → nothing at all (legacy markup unchanged); re-validated', () => {
    expect(imageDimensionAttrs({ width: 1600, height: 900 })).toEqual({ width: 1600, height: 900 })
    expect(imageDimensionAttrs(null)).toEqual({})
    expect(imageDimensionAttrs(undefined)).toEqual({})
    expect(imageDimensionAttrs({ width: 0, height: 900 })).toEqual({})
  })
})

describe('SEO-32 · captured at upload (event builder) and stored beside the URL', () => {
  const ui = src('components/wizard/BrandingMediaSection.tsx')
  it('logo and banner record the cropper output size; the cropper sizes are what they say', () => {
    expect(ui).toContain("onChange({ source: 'url', value: downloadUrl, originalFileName: 'logo.jpg', width: 512, height: 512 })")
    expect(ui).toContain("coverBanner:     { source: 'url', value: downloadUrl, originalFileName: 'banner.jpg', width: 1600, height: 900 },")
    expect(ui).toMatch(/aspectRatio=\{1\} outputWidth=\{512\} outputHeight=\{512\}/)
    expect(ui).toMatch(/outputWidth=\{1600\}\s+outputHeight=\{900\}/)
  })
  it('gallery uploads record the compression canvas size, only when valid', () => {
    expect(ui).toContain('const { result, w, h } = await compressToBudget(')
    expect(ui).toContain("ext: webp ? 'webp' : 'jpg', width: w, height: h }")
    expect(ui).toContain('const dims = sanitizeImageDimensions(width, height) ?? {}')
    expect(ui).toContain("origin: 'upload', ...dims })")
  })
  it('a pasted URL never claims a size (the app did not produce those bytes)', () => {
    expect(ui).toContain("onChange({ coverBanner: { source: 'url', value: v } })")
    expect(ui).toContain("onChange([...images, { source: 'url', value: v, origin: 'url' }])")
  })
  it('the MediaAsset type documents the optional fields', () => {
    const t = src('components/wizard/eventDetailsConfig.ts')
    expect(t).toContain('width?:            number')
    expect(t).toContain('height?:           number')
  })
})

describe('SEO-32 · a live edit that replaces the image drops the old size', () => {
  it('a NEW banner / logo URL nulls width + height; re-saving the SAME URL keeps them', async () => {
    const { buildEventEditUpdate } = await import('@/lib/events/editing/applyEdit')
    const draft = { eventDetails: { media: { coverBanner: { source: 'url', value: IMG, width: 1600, height: 900 }, logo: { source: 'url', value: IMG, width: 512, height: 512 } } } }
    const changed = buildEventEditUpdate({ bannerUrl: 'https://firebasestorage.googleapis.com/v0/b/x/o/new.jpg', logoUrl: 'https://firebasestorage.googleapis.com/v0/b/x/o/new-logo.jpg' } as never, draft, {}).updates
    expect(changed['eventDetails.media.coverBanner.width']).toBeNull()
    expect(changed['eventDetails.media.coverBanner.height']).toBeNull()
    expect(changed['eventDetails.media.logo.width']).toBeNull()
    expect(changed['eventDetails.media.logo.height']).toBeNull()
    const same = buildEventEditUpdate({ bannerUrl: ` ${IMG} `, logoUrl: IMG } as never, draft, {}).updates
    expect('eventDetails.media.coverBanner.width' in same).toBe(false)
    expect('eventDetails.media.logo.width' in same).toBe(false)
    expect(same['eventDetails.media.coverBanner.value']).toBe(IMG)
  })
})

describe('SEO-32 · the event page receives the size of the CURRENT banner only', () => {
  const ev = (media: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
    slug: 's', uid: 'u', draftId: 'd', eventType: 'custom', lifecycleStatus: 'published', pricing: { eventType: 'free', passes: [] },
    eventDetails: { info: { name: 'E', ...extra }, schedule: { startDate: '2099-01-01', timezone: 'Asia/Kolkata' }, venue: { type: 'physical' }, media },
  }) as never
  const data = { counter: null, linkedCampaign: null, exhibitorDirectory: [] } as never
  it('valid stored size → bannerDims; legacy, malformed or legacy-alias banners → null', async () => {
    const { buildEventPageProps } = await import('@/lib/events/eventPageProps')
    const dims = (m: Record<string, unknown>, extra?: Record<string, unknown>) => buildEventPageProps('s', ev(m, extra), data).props.bannerDims
    expect(dims({ coverBanner: { source: 'url', value: IMG, width: 1600, height: 900 } })).toEqual({ width: 1600, height: 900 })
    expect(dims({ coverBanner: { source: 'url', value: IMG } })).toBeNull()
    expect(dims({ coverBanner: { source: 'url', value: IMG, width: -5, height: '909' } })).toBeNull()
    // The banner comes from the legacy `coverImage` alias: whatever coverBanner holds, it is not THAT image's size.
    expect(dims({ coverBanner: { source: 'url', value: '', width: 1600, height: 900 } }, { coverImage: IMG })).toBeNull()
    expect(buildEventPageProps('s', ev({ coverBanner: { source: 'url', value: IMG } }), data).props.bannerUrl).toBe(IMG)
  })
})

describe('SEO-32 · renderers reserve the box only when the size is known; presentation unchanged', () => {
  it('Custom poster: width/height when known; legacy markup is byte-identical to before; classes (h-auto, object-contain) kept', async () => {
    const { CustomPoster } = await import('@/components/event-templates/custom/CustomPoster')
    const withDims = renderToStaticMarkup(createElement(CustomPoster, { src: IMG, title: 'T', dims: { width: 1600, height: 900 } }))
    const legacy   = renderToStaticMarkup(createElement(CustomPoster, { src: IMG, title: 'T' }))
    const bad      = renderToStaticMarkup(createElement(CustomPoster, { src: IMG, title: 'T', dims: { width: 0, height: 900 } }))
    expect(withDims).toMatch(/<img[^>]*width="1600"[^>]*height="900"/)
    expect(legacy).not.toMatch(/<img[^>]*\b(width|height)=/)
    expect(bad).toBe(legacy)
    for (const html of [withDims, legacy]) expect(html).toContain('mx-auto block h-auto max-h-[26rem] w-full object-contain')
    expect(withDims.replace(/ width="1600" height="900"/, '')).toBe(legacy)
  })
  it('the sports cover poster, register summary and invite gate spread the same attributes onto the same classes', () => {
    const sports = src('components/event-templates/sports/editorial/SportsCover.tsx')
    expect(sports).toMatch(/alt=\{`\$\{title\} event poster`\}\s+\{\.\.\.imageDimensionAttrs\(bannerDims\)\}\s+fetchPriority="high"/)
    expect(sports).toContain('className="block h-auto max-h-[38vh] w-full object-contain lg:max-h-[14rem]"')
    expect(src('app/events/[slug]/register/RegistrationUI.tsx')).toContain('<img src={bannerUrl} alt="" {...imageDimensionAttrs(bannerDims)} className="mx-auto block h-auto max-h-48 w-full rounded-md object-contain" />')
    expect(src('app/events/[slug]/register/InviteGate.tsx')).toMatch(/alt=\{`\$\{eventName\} — event poster`\}\s+\{\.\.\.imageDimensionAttrs\(bannerDims\)\}/)
    expect(src('components/event-templates/sports/SportsTemplate.tsx')).toContain('bannerDims={props.bannerDims}')
    expect(src('components/event-templates/custom/CustomHero.tsx')).toContain('<CustomPoster src={bannerUrl} title={title} dims={props.bannerDims} />')
    const reg = src('app/events/[slug]/register/page.tsx')
    // RD-POSTER-01 — still the CURRENT poster's stored size only (never the legacy field's), and now only
    // when that poster is a loadable source (coverSrc = portableImageSrc(rawCover?.value)).
    expect(reg).toContain('const bannerDims = coverSrc ? assetDimensions(rawCover) : null')
    expect(reg).toContain('bannerDims={bannerDims}')
  })
  it('nothing fetches or decodes stored images to discover a size (no server-side probing added)', () => {
    for (const f of ['lib/events/eventPageProps.ts', 'app/events/[slug]/register/page.tsx', 'lib/media/imageDimensions.ts']) {
      expect(src(f), f).not.toMatch(/\bsharp\b|image-size|probe-image|fetch\(\s*bannerUrl/)
    }
  })
})

describe('SEO-32 · Media Studio stores the VERIFIED size (Task 1.1 P2)', () => {
  it('the complete route stores each rendition\'s real frame size from its JPEG header, never the client\'s claim', () => {
    const r = src('app/api/organizer/media-studio/uploads/complete/route.ts')
    expect(r).toContain('const verdict = evaluateJpegRendition(c.rendition, profileId, head)')
    expect(r).toContain('verified.set(c.rendition, { width: verdict.width, height: verdict.height })')
    expect(r).toContain('width: dims?.width ?? null, height: dims?.height ?? null,')
    expect(r).not.toMatch(/r\.width|r\.height|sanitizeImageDimensions/)       // client-reported sizes are not read at all
    expect(r).not.toContain('Math.floor(r.width)')
  })
})

// ═══ SEO-36 ══════════════════════════════════════════════════════════════════════════════════════════════════════════

// Decision (documented in the Phase 8F.2 report): the display face STAYS declared in the root layout. Moving the
// next/font call into the surfaces that use it was implemented and measured in a production build: Turbopack's
// next-font-manifest still listed all three font files for EVERY app entry (dashboard, attendee, ops, staff included),
// so the preloads and downloads were unchanged — no gain — and the change was reverted. These tests pin that the
// public typography the decision preserves is exactly what it was.
describe('SEO-36 · display face kept global and unchanged (no route restructuring)', () => {
  it('Fraunces (normal + italic, opsz, swap) and Geist are declared once, in the root layout, on <html>', () => {
    const l = src('app/layout.tsx')
    expect(l).toContain("import { Geist, Fraunces } from 'next/font/google'")
    expect(l).toMatch(/style:\s+\['normal', 'italic'\],\s+axes:\s+\['opsz'\],\s+variable: '--font-fraunces',/)
    expect(l).toContain('className={`${geist.variable} ${fraunces.variable} h-full antialiased`}')
    expect(src('app/globals.css')).toContain("--font-display: var(--font-fraunces), Georgia, 'Times New Roman', serif;")
  })
  it('no route group was introduced and no public route folder moved', () => {
    for (const p of ['app/(public)', 'app/(site)', 'app/(marketing)']) expect(existsSync(p), p).toBe(false)
    for (const p of ['app/pricing/page.tsx', 'app/events/[slug]/page.tsx', 'app/page.tsx', 'app/(auth)/layout.tsx']) expect(existsSync(p), p).toBe(true)
  })
})

// ═══ SEO-38 ══════════════════════════════════════════════════════════════════════════════════════════════════════════

describe('SEO-38 · format pipeline unchanged (decision: no AVIF conversion)', () => {
  it('next/image keeps its default format list (WebP); no upload path encodes AVIF; originals and fallbacks untouched', () => {
    const cfg = src('next.config.ts')
    expect(cfg).not.toMatch(/formats\s*:/)
    for (const f of ['components/wizard/BrandingMediaSection.tsx', 'features/media-studio/utils/browserImage.ts', 'lib/media/galleryCompression.ts']) {
      expect(src(f), f).not.toContain('image/avif')
    }
  })
})
