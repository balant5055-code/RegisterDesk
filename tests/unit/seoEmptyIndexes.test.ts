// RD-SEO-REWORK · /results and /causes are not indexable while they are empty states, become
// indexable as soon as content exists, and never de-index on a failed read. The sitemap mirrors it.

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'

const h = vi.hoisted(() => ({
  results:   async (): Promise<unknown[]> => [],
  campaigns: async (): Promise<unknown[]> => [],
}))

vi.mock('@/lib/firebase/admin', () => ({ adminDb: {}, adminAuth: {} }))
vi.mock('@/features/race-operations/services/publicResults', () => ({
  getRecentResults:  (...a: unknown[]) => (h.results as (...x: unknown[]) => Promise<unknown[]>)(...a),
  groupRacesByEvent: () => [],
}))
vi.mock('@/lib/firebase/firestore/campaigns', () => ({
  listCampaigns: () => h.campaigns(),
}))

const results = await import('@/app/results/page')
const causes  = await import('@/app/causes/page')

const robotsOf = async (m: { generateMetadata: () => Promise<{ robots?: unknown }> }) => (await m.generateMetadata()).robots

describe('/results', () => {
  beforeEach(() => { h.results = async () => [] })
  it('is noindex, follow while no race has published results', async () => {
    expect(await robotsOf(results)).toEqual({ index: false, follow: true })
  })
  it('is indexable as soon as one race is published', async () => {
    h.results = async () => [{ eventSlug: 'run', passSlug: '10k' }]
    expect(await robotsOf(results)).toEqual({ index: true, follow: true })
  })
  it('stays indexable when the read fails — an outage never de-indexes it', async () => {
    h.results = async () => { throw new Error('firestore down') }
    expect(await robotsOf(results)).toEqual({ index: true, follow: true })
  })
  it('keeps its canonical, social image and keywords', async () => {
    const md = await results.generateMetadata()
    expect(String(md.alternates?.canonical)).toMatch(/\/results$/)
    expect(md.openGraph?.images).toBeTruthy()
    expect(md.keywords).toContain('race results')
  })
})

describe('/causes', () => {
  beforeEach(() => { h.campaigns = async () => [] })
  it('is noindex, follow with no active public campaign', async () => {
    expect(await robotsOf(causes)).toEqual({ index: false, follow: true })
  })
  it('is indexable once a campaign is listed', async () => {
    h.campaigns = async () => [{ slug: 'c1' }]
    expect(await robotsOf(causes)).toEqual({ index: true, follow: true })
  })
  it('stays indexable when the read fails', async () => {
    h.campaigns = async () => { throw new Error('index building') }
    expect(await robotsOf(causes)).toEqual({ index: true, follow: true })
  })
  it('keeps its social-specific description', async () => {
    const md = await causes.generateMetadata()
    expect((md.openGraph as { description?: string }).description).toBe('Find and donate to active fundraising campaigns from verified organizers.')
  })
})

describe('sitemap mirrors the empty-state rule', () => {
  const src = readFileSync('app/sitemap.ts', 'utf8')
  it('no longer lists /results or /causes as unconditional static entries', () => {
    expect(src).not.toMatch(/\['\/results',\s*[\d.]+\]/)
    expect(src).not.toMatch(/\['\/causes',\s*[\d.]+\]/)
  })
  it('lists each only when it has content, or when the read could not be made', () => {
    // RBC (2026-11-10) — counted after the results visibility gate: only events whose results the public may see.
    expect(src).toContain('hasResults = publicSlugs.size > 0')
    expect(src).toContain('if (hasResults !== false) staticEntries.push({ url: `${BASE_URL}/results`')
    expect(src).toContain('if (hasCauses  !== false) staticEntries.push({ url: `${BASE_URL}/causes`')
  })
})
