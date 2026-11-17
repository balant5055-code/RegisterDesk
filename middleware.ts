// Next.js middleware — runs on the Edge runtime before route handlers.
//
// What this middleware does:
//   1. Normalises /admin and /admin/ → /admin/dashboard (eliminates the 404).
//
// RD-SEO-8B · SEO-14 (owner decision, 2026-11-16) — it NO LONGER touches /events. It used to
// answer `/events?…` with a 307 to `/?…`, which sent every UTM-tagged campaign link and every
// `?type=` breadcrumb to the homepage. `/events` with any query string is now simply the event
// index, its URL and parameters intact; nothing is forwarded to another route. The page does not
// read `searchParams` (it stays an ISR prerender), so a query string cannot change what it renders
// or its canonical (always /events). The homepage never filtered its results by those parameters
// either — it only pre-filled its search bar — so no listing behaviour is lost.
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

  return NextResponse.next()
}

export const config = {
  // Only run on the bare /admin path — all other /admin/* routes are handled
  // by their page files and the layout auth check. RD-SEO-8B · SEO-14: '/events' is no longer
  // matched — the event index is never redirected, with or without a query string.
  matcher: ['/admin', '/admin/'],
}
