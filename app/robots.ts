import type { MetadataRoute } from 'next'
import { PUBLIC_BASE_URL } from '@/lib/seo/canonicalBase'

// LS1: robots.txt (was missing). Allows crawling of public marketing/discovery
// pages; disallows authenticated dashboards, admin, API, and auth flows.
// RD-SEO-8F.1 · SEO-12 — the Sitemap line uses the ONE public base URL (lib/seo/canonicalBase), the same host every
// canonical and sitemap <loc> uses. (It used to read a runtime-editable branding override.) Regenerated hourly (ISR).
export const revalidate = 3600

export default async function robots(): Promise<MetadataRoute.Robots> {
  const BASE_URL = PUBLIC_BASE_URL
  return {
    rules: {
      userAgent: '*',
      // RD-SEO-8B · SEO-10 — `/admin/login` is the one page under the disallowed /admin prefix
      // that is a public, noindexed sign-in screen. A crawler applies the LONGEST matching rule,
      // so this narrow Allow lets it fetch that page and read its noindex without opening any
      // other /admin path. Nothing broader is allowed than before.
      allow: ['/', '/admin/login'],
      // RD-SEO-01 · robots.txt matches by literal PREFIX, so a trailing slash excluded
      // the section root itself: '/dashboard/' left the real /dashboard page crawlable
      // (likewise /admin, which middleware redirects to /admin/dashboard). Dropping the
      // slash covers the root AND everything beneath it.
      //
      // Only the private APPLICATION and the API are listed here. A page that answers with
      // `robots: { index: false }` in its metadata must stay crawlable — /tickets,
      // /verify/certificate, /donations/receipt, /events/*/photos, /events/*/certificates,
      // /events/*/register/success — because blocking it here stops Google fetching the page
      // and therefore stops it ever READING the noindex, which is what actually keeps a URL out
      // of the index. A blocked URL can still be indexed from links alone, with no content.
      //
      // RD-SEO-8B · SEO-10 — the sign-in, verification, attendee-portal, staff sign-in and
      // unsubscribe pages were listed here AND carry noindex, so Google could never read that
      // noindex: /login, /forgot-password, /verify-email (and, by prefix, /verify-email-success),
      // /welcome, /attendee, /staff/login and /unsubscribe. They are removed; each keeps its own
      // `noindex` (layout or page metadata). Removing a Disallow grants no access — every one of
      // them still enforces its own authentication or token check.
      //
      // /dashboard and /admin stay disallowed: they are the signed-in application, render no
      // public content, and now ALSO answer `X-Robots-Tag: noindex` (next.config.ts, SEO-11) so
      // a client that ignores robots.txt is told the same thing.
      disallow: [
        '/dashboard',
        '/admin',
        '/api/',
      ],
    },
    sitemap: `${BASE_URL}/sitemap.xml`,
    // RD-SEO-8D · SEO-38 — no `Host:` line. It was a Yandex-only directive that Google and Bing
    // ignore (Yandex itself retired it in 2018), so it decided nothing; the preferred host is set by
    // the canonical URLs and the domain redirect. The sitemap line above is the one that matters.
  }
}
