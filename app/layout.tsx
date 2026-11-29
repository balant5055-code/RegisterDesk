import type { Metadata, Viewport } from 'next'
import { Geist, Fraunces } from 'next/font/google'
import { BASE_URL } from '@/lib/env'
import { BUSINESS_CONFIG_DEFAULTS } from '@/lib/config/businessConfig'
import { SITE } from '@/lib/marketing/seo'
import './globals.css'
// RD-SEO-G — `swiper/css` and `swiper/css/pagination` were imported here for every route,
// but no component imports Swiper any more: the stylesheet shipped on every page and styled
// nothing. Removed; re-add it beside the component if a carousel ever uses Swiper again.

// Geist is a variable font — all weights (100–900) ship in one file, so no `weight`
// array is passed (unlike Poppins). Exposed as --font-geist → --font-sans → font-sans.
const geist = Geist({
  subsets:  ['latin'],
  display:  'swap',
  variable: '--font-geist',
})

// RD-HERO-03 · the landing hero's display face. Fraunces is a variable serif with an
// optical-size axis, so the same file sets a 90px headline with fine hairlines and a 44px
// one with sturdier strokes. Loaded here (the root layout) because next/font must be
// declared in a module Next controls; exposed as --font-fraunces → --font-display →
// font-display.
//
// RD-SEO-8D · SEO-36 — corrected: it is NOT "the hero headline and nowhere else". `font-display`
// is the page-title face of the whole public site — every marketing and commercial H1
// (lib/marketing/pageTitle), section heads, the auth screens, the event templates (43 files) — so
// on most public pages it is the LCP text's font, which is why it stays preloaded. The ITALIC is
// used by the homepage hero accent and the custom event template; the opsz axis by every size.
// The signed-in dashboard and admin do not use it. Declared here, Next preloads it on every route
// (they included); scoping it to public routes needs a shared public layout, which the route tree
// does not have — see the Phase 8D report.
const fraunces = Fraunces({
  subsets:  ['latin'],
  display:  'swap',
  style:    ['normal', 'italic'],
  axes:     ['opsz'],
  variable: '--font-fraunces',
})

// LS1: metadataBase (so relative OG image URLs resolve) + default OpenGraph/Twitter
// so pages that don't set their own still share something meaningful. Kept `title`
// a plain default (no template) to avoid regressing pages that already self-brand.
//
// RD-CONF-10: the platform NAME is sourced from the branding code default (one
// source of truth) rather than a bare literal. This layout wraps every route, so
// it stays STATIC — it must not read Firestore. Runtime-editable branding applies
// to dynamic/client surfaces (sitemap, robots, event/campaign metadata, provider);
// static metadata reflects the code default and changes on redeploy.
const NAME  = BUSINESS_CONFIG_DEFAULTS.branding.platformName
// RD-SEO-8E · SEO-34 — the shared brand descriptor (see organizationJsonLd and public/favicon/site.webmanifest).
const TITLE = `${NAME} – Event Registration, Ticketing & Check-in Platform`   // brand-first: the en dash, as on /
const DESC  = 'RegisterDesk is an event registration, ticketing and check-in platform for organizers in India: create events, sell tickets, check in attendees and manage payouts in one place.'

export const metadata: Metadata = {
  metadataBase: new URL(BASE_URL),
  title: TITLE,
  description: DESC,
  applicationName: NAME,

  icons: {
    // /favicon.ico is emitted automatically from app/favicon.ico (the file convention, a byte copy
    // of public/favicon/favicon.ico), so it is not listed here — listing it again only duplicated
    // the <link>.
    //
    // 2026-11-29 — the RD ticket favicon set (public/favicon). This used to declare ONLY
    // favicon-96x96.png; that file was retired with the new set, so the one PNG <link> 404'd and
    // browsers kept showing whichever icon they had cached. The 192/512 icons belong to the web
    // manifest, not here.
    icon: [
      { url: '/favicon/favicon-16x16.png', sizes: '16x16', type: 'image/png' },
      { url: '/favicon/favicon-32x32.png', sizes: '32x32', type: 'image/png' },
    ],
    apple: '/favicon/apple-touch-icon.png',
  },

  manifest: '/favicon/site.webmanifest',

  openGraph: {
  type: 'website',
  siteName: NAME,
  // RD-SEO-8B · SEO-17 — NO `url` here. Open Graph is inherited by every page that does not set
  // its own block, and a root `url: BASE_URL` made each of those pages declare the HOMEPAGE as its
  // og:url. A page that knows its URL sets it (buildMetadata, the event, campaign, results and
  // gallery pages); every other page now simply omits og:url. metadataBase above still resolves
  // the relative image URL below.
  title: TITLE,
  description: DESC,
  // RD-SEO-G — the one OG image definition (lib/marketing/seo SITE.ogImage), with the
  // served file's real dimensions instead of a hard-coded 1200×630.
  images: [
    {
      url: SITE.ogImage.url,
      width: SITE.ogImage.width,
      height: SITE.ogImage.height,
      alt: `${NAME} – Event Registration, Ticketing & Check-in Platform`,
    },
  ],
  locale: 'en_IN',
},

  twitter: {
  card: 'summary_large_image',
  title: NAME,
  description: DESC,
  images: [SITE.ogImage.url],
},
}

// GA-7D S2: `viewport-fit=cover` so iOS populates env(safe-area-inset-*), which the
// wizard footer and other bottom-anchored controls already reference (they resolved
// to 0 without this). Next injects width/initial-scale automatically; this adds the fit.
export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
  // The browser/OS chrome colour: Android's toolbar, the iOS PWA status bar, the tab
  // strip on desktop Chrome. It is the LAST retired-magenta reference in the application
  // shell — everything public now runs on the action ramp.
  //
  // It is a literal, and it has to be: this becomes <meta name="theme-color" content="…">,
  // which the browser reads before any stylesheet exists, so a var(--action) here would
  // resolve to nothing. #4F46E5 IS --action (styles/tokens.css) — if that token ever moves,
  // this moves with it. Solid by contract: theme-color takes one colour, never a gradient.
  themeColor: '#4F46E5',
}

export default function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <html
      lang="en"
      className={`${geist.variable} ${fraunces.variable} h-full antialiased`}
    >
      <body className="min-h-full flex flex-col">
        {/* RD-SEO-07 — no AuthProvider here. Mounted at the root it initialised Firebase Auth and
            Firestore on EVERY page, marketing and event pages included. It now wraps only the surfaces
            that read the organizer session (the dashboard, Super Admin, the sign-in pages, staff/ops,
            and the registration form); see components/auth/AuthProvider.tsx for the list. */}
        {children}
      </body>
    </html>
  )
}
