// RD-EDIT-04 (Phase 4) — the wizard's side of draft concurrency.
//   • saveEventDraft sends the base version, returns the server's new version, and classifies a
//     refusal retrying cannot fix (conflict / lifecycle lock / invalid data) as DraftSaveRefused.
//   • useDraft (source contracts): the version is the baseline for every save, a conflict PAUSES
//     saving and opens the recovery prompt instead of retrying, a locked event's content is not sent.

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

vi.mock('@/lib/firebase/auth', () => ({ auth: { currentUser: { getIdToken: async () => 'tok' } } }))

import { saveEventDraft, DraftSaveRefused } from '@/lib/firebase/firestore/drafts'
import { DRAFT_VERSION_HEADER } from '@/lib/events/draftVersion'

const calls: { url: string; init: RequestInit }[] = []
const respond = (status: number, body: unknown) => vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
  calls.push({ url, init }); return new Response(JSON.stringify(body), { status })
}))
beforeEach(() => { calls.length = 0 })

describe('saveEventDraft — versioned transport', () => {
  it('sends the base version as a header and returns the new version', async () => {
    respond(200, { ok: true, version: 1700000000500 })
    const r = await saveEventDraft('u', 'd1', { currentStep: 2 }, { baseVersion: 1700000000000 })
    expect(r).toEqual({ version: 1700000000500 })
    expect((calls[0].init.headers as Record<string, string>)[DRAFT_VERSION_HEADER]).toBe('1700000000000')
    expect((calls[0].init.headers as Record<string, string>).Authorization).toBe('Bearer tok')
  })
  it('sends no version header when the baseline is unknown (the server then does not check)', async () => {
    respond(200, { ok: true })
    expect(await saveEventDraft('u', 'd1', {}, { baseVersion: null })).toEqual({ version: null })
    expect(DRAFT_VERSION_HEADER in (calls[0].init.headers as Record<string, string>)).toBe(false)
  })
  it.each([
    [409, { error: 'changed elsewhere', code: 'DRAFT_CONFLICT', serverVersion: 9 }, 'DRAFT_CONFLICT'],
    [409, { error: 'event is completed', code: 'EDIT_LOCKED', lock: 'completed' }, 'EDIT_LOCKED'],
    // RD-SETTINGS-06 — a versioned draft refuses a version-less save; never retried six times.
    [428, { error: 'This editor is out of date. Reload the page…', code: 'DRAFT_VERSION_REQUIRED' }, 'DRAFT_VERSION_REQUIRED'],
    [400, { error: 'Every sponsor needs a name.', field: 'eventDetails.sponsors' }, null],
    [422, { error: 'Gallery limit', code: 'GALLERY_LIMIT' }, 'GALLERY_LIMIT'],
  ])('a %s refusal is DraftSaveRefused (not retried) with its code and detail', async (status, body, code) => {
    respond(status, body)
    const err = await saveEventDraft('u', 'd1', {}).catch(e => e)
    expect(err).toBeInstanceOf(DraftSaveRefused)
    expect(err).toMatchObject({ status, code, message: body.error })
    expect(err.detail).toMatchObject(body)
  })
  it.each([500, 503, 429, 401])('a %s stays an ordinary (retryable) error', async status => {
    respond(status, { error: 'x' })
    const err = await saveEventDraft('u', 'd1', {}).catch(e => e)
    expect(err).toBeInstanceOf(Error)
    expect(err).not.toBeInstanceOf(DraftSaveRefused)
  })
})

describe('useDraft — concurrency contracts (source)', () => {
  const hook = readFileSync(resolve(process.cwd(), 'lib/hooks/useDraft.ts'), 'utf8')
  it('every save carries the baseline and adopts the version the server returns', () => {
    expect(hook).toContain('await saveEventDraft(uid, draftId, inFlight, { baseVersion: baseMsRef.current })')
    expect(hook).toContain('baseMsRef.current = version')
    expect(hook).not.toMatch(/baseMsRef\.current = null\s*\n\s*setLastSavedAt/)   // the old "forget the baseline" step
  })
  it('an unknown baseline is read from the server before the save, never taken from the client clock', () => {
    expect(hook).toMatch(/if \(baseMsRef\.current === null\) \{\s*const fresh = await loadEventDraft\(uid, draftId\)/)
    expect(hook).not.toContain('baseMsRef.current = Date.now()')
  })
  it('a conflict pauses saving, keeps the edits, and opens the recovery prompt (no retries)', () => {
    const refused = hook.slice(hook.indexOf('if (err instanceof DraftSaveRefused)'), hook.indexOf('if (retryRef.current >= MAX_RETRIES)'))
    expect(refused).toContain('conflictRef.current = true')
    expect(refused).toContain("kind: 'server-changed'")
    expect(refused).toContain('return')
    expect(refused).not.toContain('setTimeout')
    expect(hook).toContain("if (conflictRef.current) { setSaveState('error'); recomputeUnsaved(); return }")
    // The in-flight fields were re-queued before the refusal branch, so nothing typed is lost.
    expect(hook.indexOf('pendingRef.current = { ...inFlight, ...pendingRef.current }')).toBeLessThan(hook.indexOf('if (err instanceof DraftSaveRefused)'))
  })
  it('resolving re-bases on the version the organizer has now seen; "use saved" clears the queue', () => {
    const resolveFn = hook.slice(hook.indexOf('const resolveConflict = useCallback'))
    expect(resolveFn).toContain('conflictRef.current = false')
    expect(resolveFn).toContain('baseMsRef.current = tsToMillis(c.serverDraft.updatedAt)')
    expect(resolveFn).toContain('pendingRef.current = {}')
  })
  it('a locked event’s content fields are never queued; settle reports a conflict / refusal immediately', () => {
    expect(hook).toContain('for (const k of DRAFT_CONTENT_FIELDS) delete navOnly[k]')
    expect(hook).toContain('lockRef.current = contentEditLock(existing as unknown as Record<string, unknown>)')
    expect(hook).toContain('if (conflictRef.current || (pending && !savingRef.current && refusedRef.current)) return false')
  })
  it('Save Changes settles queued edits first, sends the version, and re-bases on the returned one', () => {
    const page = readFileSync(resolve(process.cwd(), 'app/(dashboard)/dashboard/events/new/page.tsx'), 'utf8')
    const fn = page.slice(page.indexOf('const handleSaveChanges = useCallback'), page.indexOf('const scoreGrade'))
    expect(fn.indexOf('await onSettle()')).toBeGreaterThan(0)
    expect(fn.indexOf('await onSettle()')).toBeLessThan(fn.indexOf('/save-changes'))
    expect(fn).toContain('[DRAFT_VERSION_HEADER]: String(baseVersion)')
    expect(fn).toContain("onServerSaved?.(typeof json.version === 'number' ? json.version : null)")
    expect(fn).toContain('json.notificationRequired')
  })
})
