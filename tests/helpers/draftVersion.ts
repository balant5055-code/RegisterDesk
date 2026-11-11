// RD-SETTINGS-06 — the event editor ALWAYS sends the draft version it is based on
// (x-draft-base-version), and the draft save now refuses a versioned draft's save without it (428).
// Suites that exercise OTHER behaviour of PATCH /api/organizer/drafts/[draftId] wrap the handler with
// this, so their requests look like the real client's: the CURRENT stored version is sent. A request
// that already carries a version (including a deliberately stale one) is passed through untouched —
// missing / stale versions are tested on their own in tests/unit/editParityEndpoints.test.ts.
//
// Mirrors tests/helpers/publishAgreement.ts. Emulator suites only (reads through the Admin SDK).

import { NextRequest } from 'next/server'
import { DRAFT_VERSION_HEADER, draftVersionOf } from '@/lib/events/draftVersion'

type DraftHandler = (req: NextRequest, ctx: { params: Promise<{ draftId: string }> }) => Promise<Response>

export function withDraftVersion<H extends DraftHandler>(handler: H): H {
  return (async (req: NextRequest, ctx: { params: Promise<{ draftId: string }> }) => {
    if (req.headers.has(DRAFT_VERSION_HEADER)) return handler(req, ctx)
    const { draftId } = await ctx.params
    const { adminDb } = await import('@/lib/firebase/admin')
    // The workspace a draft lives under is the route's business; any stored copy with this id gives
    // the version a real editor would hold (draft ids are unique per test run).
    const docs = (await adminDb.collectionGroup('eventDrafts').get()).docs.filter(d => d.id === draftId)
    const version = docs.length === 1 ? draftVersionOf(docs[0].data() as Record<string, unknown>) : null
    const headers = new Headers(req.headers)
    if (version !== null) headers.set(DRAFT_VERSION_HEADER, String(version))
    const body = req.method === 'GET' ? undefined : await req.text()
    return handler(new NextRequest(req.url, { method: req.method, headers, body }), { params: Promise.resolve({ draftId }) })
  }) as H
}
