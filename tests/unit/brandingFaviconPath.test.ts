// RBC release prep (2026-11-10) — the browser-tab icon used to be uploaded as asset type 'logo', so saving a favicon on
// Settings › Branding overwrote organizer-assets/{uid}/logo.{ext} (the organizer's logo, and the logo URL's download
// token). It now has its own object, favicon.{ext}, under the SAME owner-scoped storage rule. The file pickers accept
// only the image types that rule allows, so a .ico / .svg is not offered and then refused by Storage.

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'

const src = (p: string) => readFileSync(path.join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')
const PAGE = 'app/(dashboard)/dashboard/settings/branding/page.tsx'

describe('favicon and logo are separate objects', () => {
  it('the favicon is uploaded as asset type "favicon", the logo as "logo"', () => {
    const page = src(PAGE)
    expect(page).toContain("faviconUrl = await uploadOrganizerAsset(uid, 'favicon', favFile)")
    expect(page).toContain("logoUrl = await uploadOrganizerAsset(uid, 'logo', logoFile)")
    expect(page).not.toMatch(/uploadOrganizerAsset\(uid, 'logo', favFile\)/)
  })
  it('"favicon" is a declared organizer asset type, stored as organizer-assets/{uid}/{assetType}.{ext}', () => {
    const storage = src('lib/firebase/storage/index.ts')
    expect(storage).toMatch(/export type OrganizerAssetType =[\s\S]*?\| 'favicon'/)
    expect(storage).toContain('const path = `organizer-assets/${uid}/${assetType}.${ext}`')
  })
  it('the organizer-assets rule is owner-scoped for any filename, so favicon.{ext} needs no rule change', () => {
    const rules = src('storage.rules')
    expect(rules).toContain('match /organizer-assets/{uid}/{filename} {')
    expect(rules).toContain("request.resource.contentType.matches('image/(jpeg|png|webp|gif)')")
  })
  it('both pickers offer exactly the image types the rule accepts', () => {
    const page = src(PAGE)
    expect(page.match(/accept="image\/png,image\/jpeg,image\/webp,image\/gif"/g)?.length).toBe(2)
    expect(page).not.toContain('accept="image/*"')
  })
})
