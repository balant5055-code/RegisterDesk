// Next.js middleware — runs on the Edge runtime before route handlers.
//
// What this middleware does:
//   1. Normalises /admin and /admin/ → /admin/dashboard (eliminates the 404).
//   2. Redirects /events?… → /?… (307), the discovery filter contract (RD-SEO-EVENTS).
//
// What this middleware intentionally does NOT do:
//   Firebase ID-token verification requires the Firebase Admin SDK which uses
//   Node.js-only APIs and cannot run on the Edge runtime.  Full admin-identity
//   verification therefore happens in app/(admin)/layout.tsx:
//     • onAuthStateChanged resolves the Firebase user client-side.
//     • The layout calls GET /api/admin/auth-check (Node.js route handler) with
//       a Bearer token before rendering any admin content.
//     • Non-admin authenticated users see an "Access Denied" screen.
//     • Unauthenticated users are redirected to /login.
//
// If you later add HTTP-only session cookies (e.g. via a POST /api/session
// endpoint after admin login), you can verify them here with a lightweight
// fetch to /api/admin/auth-check and gain a true server-side gate.

import { type NextRequest, NextResponse } from 'next/server'

export function middleware(request: NextRequest): NextResponse {
  const { pathname } = request.nextUrl

  // Redirect bare /admin → /admin/dashboard so the route group root
  // returns a page instead of a 404.
  if (pathname === '/admin' || pathname === '/admin/') {
    return NextResponse.redirect(new URL('/admin/dashboard', request.url))
  }

  // RD-SEO-EVENTS — `/events?…` keeps its long-standing contract: a 307 to `/?…`, the discovery
  // page's own filter URL (the event breadcrumb links `/events?type=sports`). A BARE /events is
  // no longer redirected — it is the public event index (app/events/page.tsx). Handled here, not
  // in the page, so the index can stay an ISR prerender (a page that reads searchParams renders
  // per request). The matcher is exactly '/events': `/events/{slug}` never reaches this code.
  if (pathname === '/events' && request.nextUrl.search) {
    return NextResponse.redirect(new URL(`/${request.nextUrl.search}`, request.url), 307)
  }

  return NextResponse.next()
}

export const config = {
  // Only run on the bare /admin path — all other /admin/* routes are handled
  // by their page files and the layout auth check. '/events' is the bare event index only
  // (RD-SEO-EVENTS: its query-string redirect); '/events/:slug' is deliberately NOT matched.
  matcher: ['/admin', '/admin/', '/events'],
}
