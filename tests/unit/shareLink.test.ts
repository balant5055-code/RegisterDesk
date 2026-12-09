// F9 · Share — native only where appropriate, always a visible outcome, never stuck.

import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { copyLink, nativeShareAppropriate, shareOrCopy, type ShareEnv } from '@/lib/ui/shareLink'

const read  = (p: string) => readFileSync(resolve(process.cwd(), p), 'utf8')
const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\{\/\*[\s\S]*?\*\/\}/g, '').replace(/^\s*\/\/.*$/gm, '')

const DATA = { title: 'Pass', url: 'https://example.test/events/x/register?pass=p1' }
const domErr = (name: string) => Object.assign(new Error(name), { name })

function env(over: Partial<ShareEnv> = {}): ShareEnv {
  return {
    share:     vi.fn(async () => {}),
    canShare:  vi.fn(() => true),
    writeText: vi.fn(async () => {}),
    coarsePointer: true,
    ...over,
  }
}

describe('when the native sheet is offered', () => {
  it('touch-first device that can share → native', () => {
    expect(nativeShareAppropriate(env(), DATA)).toBe(true)
  })
  it('desktop (fine pointer) never gets the native sheet — the Windows production case', () => {
    expect(nativeShareAppropriate(env({ coarsePointer: false }), DATA)).toBe(false)
  })
  it('no navigator.share → no native sheet', () => {
    expect(nativeShareAppropriate(env({ share: undefined }), DATA)).toBe(false)
  })
  it('canShare(false) or a throwing canShare → no native sheet', () => {
    expect(nativeShareAppropriate(env({ canShare: () => false }), DATA)).toBe(false)
    expect(nativeShareAppropriate(env({ canShare: () => { throw new Error('x') } }), DATA)).toBe(false)
  })
  it('a browser with share but no canShare is trusted on touch devices', () => {
    expect(nativeShareAppropriate(env({ canShare: undefined }), DATA)).toBe(true)
  })
})

describe('shareOrCopy outcomes', () => {
  it('native success → shared, clipboard untouched', async () => {
    const e = env()
    expect(await shareOrCopy(DATA, e)).toBe('shared')
    expect(e.writeText).not.toHaveBeenCalled()
  })
  it('AbortError (sheet dismissed) is silent and does NOT copy', async () => {
    const e = env({ share: vi.fn(async () => { throw domErr('AbortError') }) })
    expect(await shareOrCopy(DATA, e)).toBe('dismissed')
    expect(e.writeText).not.toHaveBeenCalled()
  })
  it.each(['NotAllowedError', 'InvalidStateError', 'TypeError', 'DataError'])(
    '%s falls back to copying the link', async (name) => {
      const e = env({ share: vi.fn(async () => { throw domErr(name) }) })
      expect(await shareOrCopy(DATA, e)).toBe('copied')
      expect(e.writeText).toHaveBeenCalledWith(DATA.url)
    })
  it('desktop copies without ever calling navigator.share', async () => {
    const e = env({ coarsePointer: false })
    expect(await shareOrCopy(DATA, e)).toBe('copied')
    expect(e.share).not.toHaveBeenCalled()
  })
  it('share failure AND copy failure → failed (the caller shows the link)', async () => {
    const e = env({ share: vi.fn(async () => { throw domErr('NotAllowedError') }), writeText: vi.fn(async () => { throw new Error('denied') }) })
    expect(await shareOrCopy(DATA, e)).toBe('failed')
  })
  it('no clipboard API → failed, never a throw', async () => {
    expect(await copyLink(DATA.url, env({ writeText: undefined }))).toBe('failed')
  })
})

describe('the hook guards and reports', () => {
  const LIB = strip(read('lib/ui/shareLink.ts'))
  it('one attempt at a time — a pending share ignores re-entry', () => {
    expect(LIB).toMatch(/if \(inFlight\.current\) return/)
    expect(LIB).toMatch(/finally \{ inFlight\.current = false; setPending\(false\) \}/)
  })
  it('capability is read without a hydration mismatch (server snapshot false)', () => {
    expect(LIB).toMatch(/useSyncExternalStore\(subscribeCoarse, canNativeShareNow, \(\) => false\)/)
  })
})

describe('PassesTab uses the helper', () => {
  const TAB = strip(read('app/(dashboard)/dashboard/events/[eventId]/tabs/PassesTab.tsx'))
  it('offers Share only through useCanNativeShare and routes it through useShareLink', () => {
    expect(TAB).toMatch(/useCanNativeShare\(\)/)
    expect(TAB).toMatch(/useShareLink\(\)/)
    expect(TAB).not.toMatch(/navigator\.share/)
    expect(TAB).not.toMatch(/catch \{\s*\}/)
  })
  it('both link buttons disable while an attempt is pending', () => {
    expect((TAB.match(/disabled=\{pending\}/g) ?? []).length).toBeGreaterThanOrEqual(2)
  })
  it('every outcome is announced in a live region', () => {
    expect(TAB).toMatch(/role="status" aria-live="polite"/)
    expect(TAB).toMatch(/Link copied\./)
    expect(TAB).toMatch(/Link shared\./)
    expect(TAB).toMatch(/Couldn’t copy/)
  })
})
