// RD-REGLINK-01 + RD-POSTER-01 — regression tests for:
//   1. the dashboard "Copy Reg Link" giving a generic link that cannot work for an event whose passes are hidden;
//   2. the register page saying "This ticket type could not be found" for such an event;
//   3. an event poster stored as a browser-only blob: URL rendering as a broken image (alt text only).
// Reproduces the production case: ieee-student-branch-inauguration, one Private pass pass_dh5pormq,
// media.coverBanner.value = "blob:https://web.whatsapp.com/…".

import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  hiddenPassesNotice, HIDDEN_PASS_NOTICES, registrationPagePasses, isPubliclyListedPass,
} from '@/lib/passes/passAccess'
import { organizerRegistrationLinks, buildRegisterHref } from '@/lib/events/registerHref'
import { isPortableImageSrc, portableImageSrc, imageLinkProblem, isValidImageUrl } from '@/lib/utils/imageUrl'
import { eventImageUrls, buildEventPageProps } from '@/lib/events/eventPageProps'
import { CustomPoster } from '@/components/event-templates/custom/CustomPoster'

// eventPageProps loads the Admin SDK at import; these tests never touch Firestore (same mock as createEventWizardAudit).
vi.mock('@/lib/firebase/admin', () => ({ adminDb: {}, adminAuth: {} }))

const src = (p: string) => readFileSync(join(process.cwd(), p), 'utf8')

const SLUG = 'ieee-student-branch-inauguration'
const pub    = { id: 'pass_pub',     name: 'General',                status: 'active',   visibility: 'public' }
const priv   = { id: 'pass_dh5pormq', name: 'Entry for Inauguration', status: 'active',   visibility: 'private' }
const priv2  = { id: 'pass_priv2',   name: 'Faculty',                status: 'active',   visibility: 'private' }
const inv    = { id: 'pass_inv',     name: 'VIP',                    status: 'active',   visibility: 'invite_only', inviteCode: 'VIPGUEST26' }
const off    = { id: 'pass_off',     name: 'Old',                    status: 'inactive', visibility: 'public' }
const offPriv = { id: 'pass_offp',   name: 'Old private',            status: 'inactive', visibility: 'private' }
const noName = { id: 'pass_nn',      name: '  ',                     status: 'active',   visibility: 'private' }

const BLOB = 'blob:https://web.whatsapp.com/bf1e3497-8735-4cc0-b8dd-dc40c1a34b62'
const GOOD = 'https://firebasestorage.googleapis.com/v0/b/registerdesk-c91a3.firebasestorage.app/o/event-assets%2Fu%2Fd%2Fbanner.jpg?alt=media&token=t'

// ═══ 2 · Register page without ?passId ═════════════════════════════════════════════════════════════

describe('register page · why the pass picker is empty (hiddenPassesNotice)', () => {
  it('public pass → normal picker (no notice); the hidden pass is still not listed', () => {
    expect(hiddenPassesNotice([pub])).toBeNull()
    expect(hiddenPassesNotice([pub, priv, inv])).toBeNull()                        // mixed: public access preserved
    expect(registrationPagePasses([pub, priv, inv], null).map(p => p.id)).toEqual(['pass_pub'])
  })
  it('one Private pass (the IEEE case) → "by direct link", not "ticket type not found"', () => {
    expect(registrationPagePasses([priv], null)).toEqual([])                       // still hidden from the picker
    expect(hiddenPassesNotice([priv])).toBe('link_only')
    expect(HIDDEN_PASS_NOTICES.link_only.title).toBe('Registration is by direct link')
    expect(HIDDEN_PASS_NOTICES.link_only.body).not.toMatch(/could not be found/)
  })
  it('one Invite Only pass → invitation required', () => {
    expect(hiddenPassesNotice([inv])).toBe('invite_only')
    expect(HIDDEN_PASS_NOTICES.invite_only.body).toMatch(/invite code/)
  })
  it('multiple hidden passes → direct link when any is Private, else invitation', () => {
    expect(hiddenPassesNotice([priv, priv2])).toBe('link_only')
    expect(hiddenPassesNotice([inv, priv])).toBe('link_only')
    expect(hiddenPassesNotice([inv, { ...inv, id: 'i2' }])).toBe('invite_only')
  })
  it('no active passes → null, so the existing unavailable state is kept', () => {
    expect(hiddenPassesNotice([])).toBeNull()
    expect(hiddenPassesNotice([off, offPriv])).toBeNull()
    expect(hiddenPassesNotice([noName])).toBeNull()                                 // an unnamed pass is never offered
  })
  it('returns a mode only — no pass id, name or invite code can reach the public page', () => {
    const out = JSON.stringify([hiddenPassesNotice([inv]), HIDDEN_PASS_NOTICES])
    for (const secret of ['pass_inv', 'VIP"', 'VIPGUEST26', 'pass_dh5pormq']) expect(out).not.toContain(secret)
  })
})

describe('register page · pass id handling is unchanged (no access weakened)', () => {
  it('a valid Private pass id is admitted to the page payload; an invalid id is not', () => {
    expect(registrationPagePasses([priv], 'pass_dh5pormq').map(p => p.id)).toEqual(['pass_dh5pormq'])
    expect(registrationPagePasses([priv], 'pass_nope')).toEqual([])
    expect(registrationPagePasses([priv, priv2], 'pass_dh5pormq').map(p => p.id)).toEqual(['pass_dh5pormq'])  // never the other hidden pass
    expect(registrationPagePasses([offPriv], 'pass_offp')).toEqual([])            // inactive stays out
  })
  it('the page wires the notice into the no-passId picker only; the gate and not-found paths are untouched', () => {
    const page = src('app/events/[slug]/register/page.tsx')
    expect(page).toContain('hiddenNotice={hiddenPassesNotice(')
    expect(page).toContain('<BlockedScreen reason="PASS_NOT_FOUND" eventSlug={eventSlug} notice={hiddenNotice} />')
    expect(page).toContain('const gate = await checkRegistrationGate(slug, passId)')               // a passId still goes through the gate
    expect(page).toContain('<BlockedScreen reason="PASS_NOT_FOUND" eventSlug={slug} />')          // invalid pass id → not found
    expect(page).toContain("passInviteRequired && !passInviteConfigured(rawSelected)")              // invite-only fail-closed kept
    expect(page).toContain("const title = notice ? HIDDEN_PASS_NOTICES[notice].title : 'Registration Unavailable'")
  })
  it('the event page and the register page share ONE wording', () => {
    const admission = src('components/event-templates/custom/CustomAdmission.tsx')
    expect(admission).toContain('HIDDEN_PASS_NOTICES.link_only.title')
    expect(admission).toContain('HIDDEN_PASS_NOTICES.invite_only.body')
    expect(admission).not.toContain("'Passes for this event are shared privately.")
  })
})

// ═══ 1 · Organizer "Copy Reg Link" ═════════════════════════════════════════════════════════════════

describe('organizer copy link (organizerRegistrationLinks)', () => {
  it('a public event copies the generic registration link (unchanged)', () => {
    expect(organizerRegistrationLinks(SLUG, [pub])).toEqual({ kind: 'generic', href: `/events/${SLUG}/register` })
  })
  it('a single Private pass copies its own direct link (the IEEE case)', () => {
    expect(organizerRegistrationLinks(SLUG, [priv])).toEqual({
      kind: 'single',
      link: { passId: 'pass_dh5pormq', name: 'Entry for Inauguration', visibility: 'private', href: `/events/${SLUG}/register?passId=pass_dh5pormq` },
    })
  })
  it('a single Invite Only pass copies its direct link (the page still asks for the code)', () => {
    const r = organizerRegistrationLinks(SLUG, [inv])
    expect(r.kind).toBe('single')
    if (r.kind === 'single') { expect(r.link.visibility).toBe('invite_only'); expect(r.link.href).toBe(buildRegisterHref(SLUG, 'pass_inv')) }
    expect(JSON.stringify(r)).not.toContain('VIPGUEST26')                         // the code is never part of the link
  })
  it('several hidden passes → one link per pass to choose from, never the broken generic link', () => {
    const r = organizerRegistrationLinks(SLUG, [priv, inv, offPriv, noName])
    expect(r.kind).toBe('choose')
    if (r.kind === 'choose') {
      expect(r.links.map(l => l.passId)).toEqual(['pass_dh5pormq', 'pass_inv'])  // inactive / unnamed left out
      for (const l of r.links) expect(l.href).toContain('?passId=')
    }
    expect(JSON.stringify(r)).not.toContain(`"/events/${SLUG}/register"`)
  })
  it('mixed public + hidden keeps the generic link (lists the public pass; hidden passes stay hidden)', () => {
    expect(organizerRegistrationLinks(SLUG, [priv, pub, inv])).toEqual({ kind: 'generic', href: `/events/${SLUG}/register` })
  })
  it('no active pass → generic link, as before', () => {
    expect(organizerRegistrationLinks(SLUG, [])).toEqual({ kind: 'generic', href: `/events/${SLUG}/register` })
    expect(organizerRegistrationLinks(SLUG, [off, offPriv])).toEqual({ kind: 'generic', href: `/events/${SLUG}/register` })
  })
  it('uses the same listing rule as the public pages', () => {
    expect([pub, priv, inv, off].filter(isPubliclyListedPass).map(p => p.id)).toEqual(['pass_pub'])
  })
  it('the dashboard button is driven by it and no longer hand-builds the generic URL', () => {
    const panel = src('app/(dashboard)/dashboard/events/[eventId]/EventActionsPanel.tsx')
    expect(panel).toContain('const plan = organizerRegistrationLinks(slug, passes ?? [])')
    expect(panel).toContain('<CopyLinkButton slug={event.slug} passes={event.passes} />')
    expect(panel).not.toMatch(/`\$\{window\.location\.origin\}\/events\/\$\{slug\}\/register`/)
  })
})

// ═══ 3 · Event poster ═════════════════════════════════════════════════════════════════════════════

describe('poster source rule (isPortableImageSrc)', () => {
  it('accepts sources any browser can load', () => {
    for (const ok of [GOOD, 'http://cdn.example.com/a.jpg', 'https://pub-x.r2.dev/p.webp', '/images/placeholder.webp', 'data:image/jpeg;base64,/9j/4AAQ'])
      expect(isPortableImageSrc(ok), ok).toBe(true)
  })
  it('rejects browser-only, local, script and malformed values', () => {
    for (const bad of [BLOB, 'blob:null/1', 'file:///C:/poster.jpg', 'javascript:alert(1)', '//evil.example/x.jpg', 'data:text/html,hi', 'not a url', '', '   ', null, undefined, 42])
      expect(isPortableImageSrc(bad), String(bad)).toBe(false)
  })
  it('portableImageSrc trims good values and blanks bad ones', () => {
    expect(portableImageSrc(`  ${GOOD}  `)).toBe(GOOD)
    expect(portableImageSrc(BLOB)).toBe('')
  })
  it('does not loosen the next/Image host allow-list', () => {
    expect(isValidImageUrl('https://cdn.example.com/a.jpg')).toBe(false)
    expect(isValidImageUrl(BLOB)).toBe(false)
  })
})

describe('event page poster resolution', () => {
  const ed = (cover: string, extra: Record<string, unknown> = {}) => ({ info: { name: 'Student Branch Inauguration', ...extra }, media: { coverBanner: { source: 'url', value: cover }, logo: { source: 'url', value: '' } } }) as never
  it('a valid poster URL is used unchanged (existing working events unaffected)', () => {
    expect(eventImageUrls(ed(GOOD)).bannerUrl).toBe(GOOD)
  })
  it('the stored blob: poster (IEEE) resolves to NO poster', () => {
    expect(eventImageUrls(ed(BLOB)).bannerUrl).toBe('')
  })
  it('a missing poster stays empty; a legacy alias is still used when the current value is unusable', () => {
    expect(eventImageUrls(ed('')).bannerUrl).toBe('')
    expect(eventImageUrls(ed(BLOB, { coverImage: GOOD })).bannerUrl).toBe(GOOD)
  })

  const event = (cover: string) => ({
    slug: SLUG, uid: 'u', draftId: 'd', eventType: 'custom', lifecycleStatus: 'published',
    pricing: { eventType: 'paid', passes: [priv] },
    eventDetails: {
      info: { name: 'Student Branch Inauguration' },
      schedule: { startDate: '2099-12-22', endDate: '2099-12-22', startTime: '10:00', endTime: '15:45', timezone: 'Asia/Kolkata' },
      venue: { type: 'physical' },
      media: { coverBanner: { source: 'url', value: cover }, logo: { source: 'url', value: '' }, galleryImages: [{ source: 'url', value: BLOB }, { source: 'url', value: GOOD }] },
    },
  }) as never
  const data = { counter: null, linkedCampaign: null, exhibitorDirectory: [] } as never
  const props = (cover: string) => buildEventPageProps(SLUG, event(cover), data).props as unknown as Record<string, unknown>

  it('the page props of the IEEE-shaped event carry no poster and build without error', () => {
    const p = props(BLOB)
    expect(p.bannerUrl).toBe('')
    expect(JSON.stringify(p)).not.toContain('blob:')                              // not in gallery, metadata or anywhere else
    expect((p.gallery as Array<{ value: string }>).map(g => g.value)).toEqual([GOOD])
  })
  it('a valid poster reaches the page props', () => {
    expect(props(GOOD).bannerUrl).toBe(GOOD)
  })
  it('the custom hero shows its designed no-poster plate when there is no usable poster', () => {
    const hero = src('components/event-templates/custom/CustomHero.tsx')
    expect(hero).toMatch(/\{bannerUrl \? \(\s*<CustomPoster src=\{bannerUrl\}/)
    expect(hero).toContain('No artwork: a typographic plate rather than an empty frame.')
  })
})

describe('CustomPoster', () => {
  it('renders a valid poster whole, with its alt text and no fallback', () => {
    const html = renderToStaticMarkup(createElement(CustomPoster, { src: GOOD, title: 'Student Branch Inauguration' }))
    expect(html).toContain(`src="${GOOD.replace(/&/g, '&amp;')}"`)
    expect(html).toContain('alt="Student Branch Inauguration — event poster"')
    expect(html).toContain('object-contain')                                     // aspect ratio preserved, never cropped
    expect(html).not.toContain('Poster unavailable')
  })
  it('a poster that fails to load switches to a labelled fallback instead of a broken image (and logs it)', () => {
    const poster = src('components/event-templates/custom/CustomPoster.tsx')
    expect(poster).toContain('onError={() => setFailed(true)}')
    expect(poster).toContain('img.complete && img.naturalWidth === 0')          // failures before hydration are caught too
    expect(poster).toContain('Poster unavailable')
    expect(poster).toContain("console.warn('[CustomPoster] event poster failed to load'")
  })
})

describe('the wizard refuses an image link nobody else can load', () => {
  it('explains a blob: link and a non-http link; accepts real links', () => {
    expect(imageLinkProblem(BLOB)).toMatch(/only works in the browser tab it was copied from/)
    expect(imageLinkProblem('file:///C:/a.jpg')).toMatch(/https:\/\//)
    expect(imageLinkProblem(GOOD)).toBeNull()
    expect(imageLinkProblem('')).toBeNull()                                        // clearing the field is allowed
  })
  it('banner, logo and gallery URL inputs all check before saving', () => {
    const w = src('components/wizard/BrandingMediaSection.tsx')
    expect(w.match(/const problem = imageLinkProblem\(v\)/g)).toHaveLength(3)
    expect(w).toMatch(/if \(problem\) \{ setWarn\(problem\); return \}[^\n]*\r?\n\s*onChange\(\{ coverBanner:/)
    expect(w).toMatch(/if \(problem\) \{ setWarn\(problem\); return \}[^\n]*\r?\n\s*onChange\(\{ source: 'url', value: v \}\)/)
  })
  it('the register page and the ticket page apply the same rule to the poster', () => {
    expect(src('app/events/[slug]/register/page.tsx')).toContain('const coverSrc  = portableImageSrc(rawCover?.value)')
    expect(src('app/tickets/[registrationId]/page.tsx')).toContain('const bannerUrl  = portableImageSrc(ed?.media?.coverBanner?.value)')
  })
})
