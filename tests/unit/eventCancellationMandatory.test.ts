// Phase 5F.1 — the event cancellation email is MANDATORY; /status cancellation protects immediately.
// Source contracts + route wiring with the lifecycle and the protection pass mocked (no Firestore, no provider).

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { NextRequest } from 'next/server'

const read = (p: string) => readFileSync(resolve(process.cwd(), p), 'utf8')
const code = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
const fnBody = (src: string, start: string, end: string) => src.slice(src.indexOf(start), src.indexOf(end, src.indexOf(start) + start.length))

const h = vi.hoisted(() => ({
  transition: vi.fn(),
  slugFor: vi.fn(),
  protect: vi.fn(),
}))
vi.mock('@/lib/team/workspace', () => ({ authorizeWorkspace: async () => ({ ok: true, workspaceUid: 'org1', callerUid: 'org1' }) }))
vi.mock('@/lib/events/lifecycle', () => ({ applyLifecycleTransition: h.transition }))
vi.mock('@/lib/registrations/eventCancellationProtection', () => ({ eventSlugForDraft: h.slugFor, protectCancelledEvent: h.protect }))

import { POST } from '@/app/api/organizer/events/[eventId]/status/route'

const call = (action: string) => POST(
  new NextRequest('http://x/api/organizer/events/d1/status', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action, cancelReason: 'Venue flooded' }) }),
  { params: Promise.resolve({ eventId: 'd1' }) },
)

describe('POST /status — cancellation starts the protection pass immediately', () => {
  beforeEach(() => {
    h.transition.mockReset().mockResolvedValue({ success: true, lifecycleStatus: 'cancelled', statusCode: 200 })
    h.slugFor.mockReset().mockResolvedValue('run-2099')
    h.protect.mockReset().mockResolvedValue({ status: 'completed', scanned: 1, protected: 0, budgetExhausted: false })
  })

  it('a successful cancel runs the pass once, for the event\'s slug, with the /cancel budget', async () => {
    const res = await call('cancel')
    expect(res.status).toBe(200)
    expect(h.transition).toHaveBeenCalledWith('org1', 'd1', 'cancel', 'Venue flooded', undefined, 'org1')
    expect(h.slugFor).toHaveBeenCalledWith('org1', 'd1')
    expect(h.protect).toHaveBeenCalledTimes(1)
    expect(h.protect).toHaveBeenCalledWith('run-2099', { budgetMs: 8_000 })
  })

  it('a refused cancel (e.g. already cancelled) never runs the pass', async () => {
    h.transition.mockResolvedValue({ success: false, error: 'already cancelled', statusCode: 409 })
    expect((await call('cancel')).status).toBe(409)
    expect(h.protect).not.toHaveBeenCalled()
  })

  it.each(['close_registrations', 'reopen_registrations', 'complete', 'archive', 'unpublish'])('%s never runs cancellation protection', async action => {
    h.transition.mockResolvedValue({ success: true, lifecycleStatus: 'x', statusCode: 200 })
    expect((await call(action)).status).toBe(200)
    expect(h.slugFor).not.toHaveBeenCalled()
    expect(h.protect).not.toHaveBeenCalled()
  })

  it('a protection failure does not fail the committed cancellation (the cron finishes it)', async () => {
    h.protect.mockRejectedValue(new Error('firestore unavailable'))
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const res = await call('cancel')
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ success: true, lifecycleStatus: 'cancelled' })
    err.mockRestore()
  })

  it('no slug resolved ⇒ nothing to protect yet (the cron discovers it)', async () => {
    h.slugFor.mockResolvedValue(null)
    expect((await call('cancel')).status).toBe(200)
    expect(h.protect).not.toHaveBeenCalled()
  })

  it('an invalid action is rejected before any transition', async () => {
    expect((await call('delete_everything')).status).toBe(400)
    expect(h.transition).not.toHaveBeenCalled()
  })
})

describe('source contracts — the cancellation email is mandatory', () => {
  it('neither the pass nor staging nor delivery reads the legacy cancellation setting', () => {
    expect(code(read('lib/registrations/eventCancellationProtection.ts'))).not.toMatch(/sendEventCancellation/)
    const notices = code(read('lib/notifications/attendeeEventNotices.ts'))
    const stage = fnBody(notices, 'export async function stageEventCancelledNotice', '\n}\n')
    expect(stage).not.toMatch(/sendEventCancellation|organizerAllows|allowed/)
    const delivery = code(read('lib/notifications/attendeeNoticeDelivery.ts'))
    const cancelled = fnBody(delivery, 'export async function deliverEventCancelled', '\nexport ')
    expect(cancelled).not.toMatch(/sendEventCancellation|organizerAllows/)
  })

  it('an unavailable provider is a retryable FAILURE for the cancellation email (not a terminal skip)', () => {
    const delivery = code(read('lib/notifications/attendeeNoticeDelivery.ts'))
    const cancelled = fnBody(delivery, 'export async function deliverEventCancelled', '\nexport ')
    expect(cancelled).toMatch(/if \(!notificationEngine\.isAvailable\(NotificationChannel\.EMAIL, provider\)\) return \{ kind: 'failed'/)
    expect(cancelled).not.toContain('email_not_configured')
  })

  it('the event-UPDATE email still honours its preference (unchanged)', () => {
    const delivery = code(read('lib/notifications/attendeeNoticeDelivery.ts'))
    const updated = fnBody(delivery, 'export async function deliverEventUpdated', '\nexport ')
    expect(updated).toContain("if (!(await organizerAllows(organizerUid, 'sendEventUpdates'))) return { kind: 'skip', reason: 'organizer_disabled' }")
    const notices = code(read('lib/notifications/attendeeEventNotices.ts'))
    expect(notices).toContain("if (!(await organizerAllows(i.organizerUid, 'sendEventUpdates'))) return 'disabled'")
  })

  it('/status protects only after a SUCCESSFUL cancel, via the same functions /cancel uses', () => {
    const status = code(read('app/api/organizer/events/[eventId]/status/route.ts'))
    expect(status).toMatch(/if \(result\.success && action === 'cancel'\) \{[\s\S]{0,300}protectCancelledEvent\(slug, \{ budgetMs: 8_000 \}\)/)
    const cancel = code(read('app/api/organizer/events/[eventId]/cancel/route.ts'))
    expect(cancel).toContain('protectCancelledEvent(')
  })

  it('settings: the cancellation toggle is visible, locked on, and says it is always sent', () => {
    const page = read('app/(dashboard)/dashboard/settings/page.tsx')
    expect(page).toMatch(/label="Event Cancellation Notices"[\s\S]{0,200}description="Always sent to registered attendees\."[\s\S]{0,120}locked/)
    const toggle = fnBody(page, 'function Toggle(', '\n}\n')
    expect(toggle).toContain('const checked = locked ? true : checkedProp')
    expect(toggle).toContain('disabled={locked}')
    expect(toggle).toContain('onClick={locked ? undefined : () => onChange(!checked)}')
    // the update toggle stays a normal, editable switch
    const upd = page.slice(page.indexOf('label="Event Updates"'), page.indexOf('/>', page.indexOf('label="Event Updates"')))
    expect(upd).toContain('onChange={setCommUpd}')
    expect(upd).not.toMatch(/\blocked\b/)
  })
})
