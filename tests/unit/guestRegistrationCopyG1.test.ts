// PRODUCT RULE (2026-11-16) — every event allows guest registration. The organizer- and reviewer-facing copy must
// never promise a sign-in or approved-contact restriction the platform no longer enforces (source contracts).

import { describe, it, expect, vi } from 'vitest'

// Rendering the form builder loads the Firebase CLIENT SDK at module scope; a placeholder key lets it initialise
// offline (nothing here talks to Firebase). The Admin SDK is not needed.
vi.hoisted(() => { process.env.NEXT_PUBLIC_FIREBASE_API_KEY ||= 'test-placeholder-api-key' })
vi.mock('@/lib/firebase/admin', () => ({ adminDb: {}, adminAuth: {} }))
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const src = (p: string) => readFileSync(resolve(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')
const RESTRICTION = /only (pre-?approved )?contacts (on this list )?can|registrants must verify|not approved for this event|validation at registration|sign in to register|login required/i

describe('G1 · no UI promises a registration restriction that is not enforced', () => {
  it('event builder Step 3: the approved-contact option, panel and notice say registration stays open', () => {
    const c = src('components/event-builder/steps/Step3View.tsx')
    expect(c).not.toMatch(RESTRICTION)
    expect(c).toContain('Keep a list of expected attendees. Registration stays open to everyone.')
    expect(c).toContain('It does not restrict who can register.')
    expect(c).toContain("selectedOption.id === 'approved_contacts' ? 'Anyone can register. Your list is kept for reference.'")
    expect(c).toContain('Only people with the correct code can register')              // invite codes ARE still enforced
  })

  it('event builder Step 2: "Private" only unlists the event — it never promises an approved-people restriction', () => {
    const c = src('components/event-builder/steps/Step2View.tsx')
    expect(c).not.toMatch(/Restrict access to approved people|Only invited people can access and register/)
    expect(c).toContain('Add an invite code to restrict registration')
  })

  it('registration form builder: the old Login & Identity toggles are gone; guests are always allowed', () => {
    const c = src('components/wizard/RegistrationFormBuilder.tsx')
    expect(c).toContain('data-testid="guest-registration-note"')
    expect(c).not.toMatch(/label="(Require Login|Allow Guest Registration|Email Verification|Mobile Verification)"/)
  })

  it('registration form Settings tab RENDERS the Attendee access note and no login toggles — even for legacy strict rules', async () => {
    const { renderToStaticMarkup } = await import('react-dom/server')
    const { createElement } = await import('react')
    const { SettingsTab } = await import('@/components/wizard/RegistrationFormBuilder')
    const { makeBlankFormDraft } = await import('@/components/wizard/registrationFormConfig')
    const rules = { ...makeBlankFormDraft().registrationRules,
      requireLogin: true, allowGuestRegistration: false, requireEmailVerification: true, requireMobileVerification: true }
    const html = renderToStaticMarkup(createElement(SettingsTab, { rules, onChange: () => {} }))
    const text = html.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/\s+/g, ' ')
    expect(html).toContain('data-testid="guest-registration-note"')
    expect(text).toContain('Anyone can register as a guest')
    expect(text).not.toMatch(/Require Login|Allow Guest Registration|Email Verification|Mobile Verification|Login & Identity/)
  })

  it('admin preview: approved contacts are shown as not enforced, with open registration', () => {
    const c = src('app/(admin-preview)/admin/preview/events/[slug]/AdminEventPreview.tsx')
    expect(c).not.toMatch(RESTRICTION)
    expect(c).toContain("kind={access.mode === 'approved_contacts' ? 'configured_only' : 'enforced'}")
    expect(c).toContain('Registration stays open to everyone')
    expect(src('app/api/admin/events/[slug]/preview/route.ts')).toMatch(/label: 'Require sign-in',\s+value: yes\(r\.requireLogin\),\s+enforcement: 'platform_disabled'/)
  })

  it('public Custom page and register page carry no sign-in requirement', () => {
    expect(src('components/event-templates/custom/CustomAdmission.tsx')).not.toMatch(/invited guests|approved contacts/i)
    expect(src('app/events/[slug]/register/RegisterClient.tsx')).not.toMatch(RESTRICTION)
  })
})
