import type { Metadata } from 'next'
import Link from 'next/link'
import Image from 'next/image'
import { notFound } from 'next/navigation'
import {
  Heart, Shield, Users, Calendar, Target,
  CheckCircle, ExternalLink, ArrowLeft,
} from 'lucide-react'
import { HomeShell }      from '@/components/discovery/home/HomeShell'
import { Container }      from '@/components/ui/Container'
import { marketingButton } from '@/lib/marketing/theme'
import { getCampaignBySlug, getCampaignCounter } from '@/lib/firebase/firestore/campaigns'
import { isValidImageUrl, safeImageUrl } from '@/lib/utils/imageUrl'
import { isContentTakenDown } from '@/lib/admin/moderation'
import { campaignLinkedEventAllows } from '@/lib/campaigns/linkedEventGate'
import { campaignAcceptsDonations, campaignRobots } from '@/lib/campaigns/campaignIndexability'
import { serializeJsonLd, socialImages } from '@/lib/marketing/seo'
import { clipText } from '@/lib/events/eventJsonLd'
import ReportButton from '@/components/report/ReportButton'
import { ROUTES } from '@/config/navigation'
import {
  DONATION_SUBTYPE_LABELS,
  BENEFICIARY_TYPE_LABELS,
  type DonationCampaignSubtype,
  type BeneficiaryType,
} from '@/lib/campaigns/campaignDetailsConfig'
import { CampaignDetailClient, type ClientDonationSettings } from './CampaignDetailClient'
import { getBrandingConfig } from '@/lib/config/resolveBrandingConfig'
import { PUBLIC_BASE_URL } from '@/lib/seo/canonicalBase'

// ─── Config ───────────────────────────────────────────────────────────────────

export const revalidate = 60

// ─── Types ────────────────────────────────────────────────────────────────────

type PageProps = { params: Promise<{ slug: string }> }

// ─── Metadata ─────────────────────────────────────────────────────────────────

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const { slug } = await params
  // Runtime-editable platform identity (this route is already dynamic/ISR).
  const { platformName } = await getBrandingConfig()
  const baseUrl = PUBLIC_BASE_URL   // RD-SEO-8F.1 · SEO-12 — the one public base URL (lib/seo/canonicalBase)
  const campaign = await getCampaignBySlug(slug)
  // RD-SEO-8B · SEO-15 — a missing campaign is never indexable (the layout 404s it as well).
  if (!campaign) return { title: `Campaign Not Found – ${platformName}`, robots: { index: false, follow: false } }

  // RD-SEO-02 · the page body 404s a cancelled or taken-down campaign, but this function ran
  // BEFORE that and still described it in full — title, tagline and cover image, on a URL the
  // sitemap had already advertised. A crawler that saw the preview before the takedown kept a
  // rich snippet for a campaign the platform refuses to serve.
  //
  // Mirrored, not re-decided: the same two gates the body applies, in the same order. Nothing
  // about the campaign is returned here, because a 404 has nothing to preview.
  if (campaign.status === 'cancelled' || isContentTakenDown(campaign.moderationStatus)) {
    return { title: `Campaign Not Found – ${platformName}`, robots: { index: false, follow: false } }
  }
  // A campaign linked to an event that is not public (pending approval, rejected, unpublished,
  // cancelled, …) is 404'd by the layout — and streamed metadata would otherwise still carry its
  // title, tagline and canonical. Same gate as the layout (lib/campaigns/linkedEventGate).
  if (!(await campaignLinkedEventAllows(campaign, slug))) {
    return { title: `Campaign Not Found – ${platformName}`, robots: { index: false, follow: false } }
  }

  const cd    = campaign.campaignDetails
  const title = cd.basics.title || 'Fundraising Campaign'
  // RD-SEO-8C · SEO-31 — the story fallback is cut at a word boundary, never mid-word.
  const desc  = cd.basics.tagline || clipText(cd.basics.story ?? '', 160)
  // Only reference an approved image in social metadata (never a Google thumbnail).
  // RD-SEO-8C — and never for a PRIVATE campaign: its link stays shareable, but a preview card is
  // copied wherever the link is pasted, so it carries the site image rather than the cover.
  const image = campaign.visibility === 'private' ? null : safeImageUrl(cd.media.coverImageUrl)
  // RD-SEO-02 · ONE url for the canonical, Open Graph and the JSON-LD below. RD-SEO-8F.1 · SEO-12 — every base URL is
  // now the same PUBLIC_BASE_URL (lib/seo/canonicalBase), so this file and canonical() can no longer disagree.
  const url = `${baseUrl}/campaign/${slug}`

  return {
    title:       `${title} – ${platformName}`,
    description: desc,
    metadataBase: new URL(baseUrl),
    alternates:  { canonical: url },
    // Matches the event route: a PRIVATE campaign stays reachable by its link, but must not
    // be indexed (noindex, nofollow). The sitemap already withholds it; this closes the
    // shared-link path in.
    // RD-SEO-8B · SEO-15 — and a public campaign is indexable only while it is ACTIVE: paused,
    // ended and unrecognised states answer noindex, follow — the same rule the sitemap's query
    // uses (lib/campaigns/campaignIndexability), so the two cannot disagree. Viewing is unchanged.
    robots: campaignRobots(campaign),
    // RD-SEO-8C · SEO-16/31 — every card has an image: the campaign's approved cover, else the site
    // image (socialImages). The cover is no longer declared 1200×630 — an organizer's upload has no
    // stored dimensions, and false ones mislead the crawlers that trust them (as on event pages).
    openGraph: {
      title,
      description: desc,
      url,
      type:        'website',
      siteName:    platformName,
      locale:      'en_IN',
      images:      socialImages(image).og.map(i => ({ ...i, alt: title })),
    },
    twitter: {
      card:  'summary_large_image',
      title,
      description: desc,
      images: socialImages(image).twitter,
    },
  }
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function formatRupees(paise: number): string {
  const rupees = Math.floor(paise / 100)
  if (rupees >= 10_000_000) return `₹${(rupees / 10_000_000).toFixed(1)}Cr`
  if (rupees >= 100_000)    return `₹${(rupees / 100_000).toFixed(1)}L`
  if (rupees >= 1_000)      return `₹${(rupees / 1_000).toFixed(1)}K`
  return `₹${rupees.toLocaleString('en-IN')}`
}

function daysRemaining(endDate: string): number {
  const end  = new Date(endDate + 'T23:59:59')
  const diff = end.getTime() - Date.now()
  return Math.max(0, Math.ceil(diff / (1_000 * 60 * 60 * 24)))
}

function progressPercent(raisedPaise: number, goalRupees: number | null): number {
  if (!goalRupees || goalRupees <= 0) return 0
  return Math.min(100, Math.round((raisedPaise / (goalRupees * 100)) * 100))
}

// ─── JSON-LD ──────────────────────────────────────────────────────────────────
//
// RD-SEO-02 · event pages have carried schema.org markup since RD-SEO-01; donation campaigns
// are sitemapped and indexable and had none, so a crawler saw a page about money with nothing
// machine-readable describing what it is or who receives it.
//
// ═══ WHAT IS DELIBERATELY NOT HERE: THE MONEY ════════════════════════════════
// No goal, raised total or donor count. Not an oversight — `DonateAction.monetaryValue` means
// the amount a donation IS, not the amount a campaign is trying to RAISE, and there is no
// schema.org property on DonateAction that honestly means "fundraising goal". Putting the
// target there would publish a machine-readable claim that every donation is worth ₹target.
// The figures are already on the page for humans; the markup states only what it can state
// truthfully. If Google ever ships a fundraiser-goal vocabulary, that is the time to add it.
//
// Every value below is read from the stored campaign — nothing is derived, defaulted or
// inferred, and each optional field is omitted entirely when the record does not carry it,
// rather than emitted empty.
function buildCampaignJsonLd(input: {
  url: string
  title: string
  description: string
  image: string | null
  organizerName: string
  organizerWebsite: string
  beneficiaryName: string
  startDate: string
  endDate: string
}): Record<string, unknown> {
  const org = input.organizerName.trim()
  const site = input.organizerWebsite.trim()
  const beneficiary = input.beneficiaryName.trim()

  return {
    '@context': 'https://schema.org',
    '@type':    'DonateAction',
    name:        input.title,
    ...(input.description ? { description: input.description } : {}),
    url:         input.url,
    // The donate flow lives on this same page, so the entry point IS this URL.
    target: { '@type': 'EntryPoint', urlTemplate: input.url },
    ...(input.image ? { image: input.image } : {}),
    // `recipient` is the party being funded; `agent` would be the donor, who is unknown here.
    // Emitted only when the campaign actually names a beneficiary or an organizer.
    ...(beneficiary || org
      ? {
          recipient: {
            '@type': 'Organization',
            name:    beneficiary || org,
            ...(site ? { url: site } : {}),
          },
        }
      : {}),
    // Dates are stored as ISO "YYYY-MM-DD" and emitted verbatim — no timezone is invented.
    ...(input.startDate ? { startTime: input.startDate } : {}),
    ...(input.endDate   ? { endTime:   input.endDate   } : {}),
  }
}

// ─── Page ─────────────────────────────────────────────────────────────────────

export default async function CampaignPage({ params }: PageProps) {
  const { slug } = await params
  // RD-SEO-8F.1 · SEO-12 — the JSON-LD canonical URL uses the one public base URL (no config read for it).
  const baseUrl = PUBLIC_BASE_URL
  const [campaign, counter] = await Promise.all([
    getCampaignBySlug(slug),
    getCampaignCounter(slug),
  ])

  if (!campaign || campaign.status === 'cancelled') notFound()
  // Admin moderation — a taken-down campaign is not publicly viewable.
  if (isContentTakenDown(campaign.moderationStatus)) notFound()

  const cd = campaign.campaignDetails
  const ds = campaign.donationSettings

  const totalRaisedPaise = counter?.totalRaisedPaise ?? campaign.totalRaisedPaise ?? 0
  const donorCount       = counter?.donorCount       ?? campaign.donorCount       ?? 0
  const goalRupees       = cd.goal.targetAmountRupees
  const days             = daysRemaining(cd.goal.endDate)
  const progress         = progressPercent(totalRaisedPaise, goalRupees)
  const is80G            = cd.taxConfig.enabled

  const subtypeLabel =
    DONATION_SUBTYPE_LABELS[campaign.eventSubtype as DonationCampaignSubtype] ?? ''
  const beneficiaryTypeLabel =
    BENEFICIARY_TYPE_LABELS[cd.beneficiary.type as BeneficiaryType] ?? ''

  // Build a plain-object settings shape (no Firestore types) for the Client Component
  const clientSettings: ClientDonationSettings = ds
    ? {
        suggestedAmountsRupees: ds.amounts.suggestedAmountsRupees,
        allowCustomAmount:      ds.amounts.allowCustomAmount,
        minimumAmountRupees:    ds.amounts.minimumAmountRupees,
        maximumAmountRupees:    ds.amounts.maximumAmountRupees,
        allowAnonymous:         ds.donorExperience.allowAnonymous,
        allowDedications:       ds.donorExperience.allowDedications,
        allowMessages:          ds.donorExperience.allowMessages,
      }
    : {
        suggestedAmountsRupees: [100, 500, 1000, 5000],
        allowCustomAmount:      true,
        minimumAmountRupees:    10,
        maximumAmountRupees:    null,
        allowAnonymous:         true,
        allowDedications:       true,
        allowMessages:          true,
      }

  // RD-SEO-02 · withheld for a PRIVATE campaign, which metadata marks noindex: structured data
  // for a page that must not be indexed would be the one thing still advertising it.
  // RD-SEO-8C · and for any campaign that is not ACCEPTING donations right now — paused, ended,
  // unknown status, or donation settings that leave no amount to give. A DonateAction says "donate
  // here"; it now appears only when create-order would accept the donation
  // (lib/campaigns/campaignIndexability `campaignAcceptsDonations`). The donate UI is unchanged.
  const jsonLd = !campaignAcceptsDonations(campaign)
    ? null
    : buildCampaignJsonLd({
        url:              `${baseUrl}/campaign/${slug}`,
        title:            cd.basics.title || 'Fundraising Campaign',
        // RD-SEO-8C · SEO-31 — cut at a word boundary (with an ellipsis), never mid-word.
        description:      cd.basics.tagline || clipText(cd.basics.story ?? '', 160),
        image:            safeImageUrl(cd.media.coverImageUrl),
        organizerName:    cd.organizer.name,
        organizerWebsite: cd.organizer.website,
        beneficiaryName:  cd.beneficiary.name,
        startDate:        cd.goal.startDate,
        endDate:          cd.goal.endDate,
      })

  return (
    <HomeShell>
      {jsonLd && (
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{
            // RD-SEO-8C — the shared serializeJsonLd (lib/marketing/seo): escapes < > & and the
            // two line separators, so no organizer-written title or story can close this element.
            __html: serializeJsonLd(jsonLd),
          }}
        />
      )}

      {/* ── Hero image ───────────────────────────────────────────────────────── */}
      {isValidImageUrl(cd.media.coverImageUrl) ? (
        <div className="relative h-[240px] w-full sm:h-[320px] lg:h-[380px]">
          <Image
            src={cd.media.coverImageUrl}
            alt={cd.basics.title}
            fill
            className="object-cover"
            priority
          />
          <div className="absolute inset-0 bg-gradient-to-t from-black/60 via-black/20 to-transparent" />
        </div>
      ) : (
        <div className="h-[120px] w-full bg-muted sm:h-[160px]" />
      )}

      {/* ── Body ─────────────────────────────────────────────────────────────── */}
      <Container className="py-6 sm:py-8 lg:py-10">
        {/* Back link */}
        <Link
          href={ROUTES.HOME}
          className="mb-6 inline-flex items-center gap-1.5 text-sm text-muted-foreground transition-colors hover:text-foreground"
        >
          <ArrowLeft className="size-4" aria-hidden />
          Back
        </Link>

        <div className="lg:grid lg:grid-cols-[minmax(0,1fr)_380px] lg:gap-10 xl:gap-14">

          {/* ── Left column ───────────────────────────────────────────────────── */}
          <div className="flex flex-col gap-8">

            {/* Title + organizer line */}
            <div>
              {subtypeLabel && (
                <span className="mb-3 inline-block rounded-full bg-orange-100 px-3 py-0.5 text-xs font-medium text-orange-700">
                  {subtypeLabel}
                </span>
              )}
              <h1 className="text-2xl font-bold leading-tight tracking-tight text-foreground sm:text-3xl lg:text-4xl">
                {cd.basics.title}
              </h1>
              {cd.basics.tagline && (
                <p className="mt-2 text-base text-muted-foreground sm:text-lg">{cd.basics.tagline}</p>
              )}
              <p className="mt-3 text-sm text-muted-foreground">
                Fundraiser by{' '}
                <span className="font-medium text-foreground">{cd.organizer.name}</span>
                {cd.beneficiary.name && (
                  <>
                    {' '}for{' '}
                    <span className="font-medium text-foreground">{cd.beneficiary.name}</span>
                  </>
                )}
              </p>
            </div>

            {/* Progress card — mobile only (above the fold) */}
            <div className="rounded-2xl border border-border bg-card p-5 shadow-sm lg:hidden">
              <ProgressBlock
                totalRaisedPaise={totalRaisedPaise}
                goalRupees={goalRupees}
                donorCount={donorCount}
                days={days}
                progress={progress}
                showGoal={cd.goal.showGoalAmount}
              />
            </div>

            {/* Mobile donation widget */}
            <div className="lg:hidden">
              <CampaignDetailClient
                settings={clientSettings}
                campaignSlug={slug}
                campaignTitle={cd.basics.title}
              />
            </div>

            {/* Trust badges */}
            <div className="flex flex-wrap gap-3">
              {is80G && (
                <div className="flex items-center gap-2 rounded-full border border-emerald-200 bg-emerald-50 px-3 py-1.5 text-sm font-medium text-emerald-700">
                  <Shield className="size-4" aria-hidden />
                  80G Tax Exemption
                </div>
              )}
              <div className="flex items-center gap-2 rounded-full border border-border bg-card px-3 py-1.5 text-sm text-muted-foreground">
                <CheckCircle className="size-4" aria-hidden />
                Verified Campaign
              </div>
              {cd.taxConfig.organizationPan && (
                <div className="flex items-center gap-2 rounded-full border border-border bg-card px-3 py-1.5 font-mono text-xs text-muted-foreground">
                  PAN: {cd.taxConfig.organizationPan.toUpperCase()}
                </div>
              )}
            </div>

            {/* Campaign Story */}
            {cd.basics.story && (
              <Section title="About this Campaign">
                <div className="leading-relaxed text-sm text-muted-foreground whitespace-pre-wrap">
                  {cd.basics.story}
                </div>
              </Section>
            )}

            {/* Beneficiary & Impact */}
            {(cd.beneficiary.name || cd.beneficiary.description) && (
              <Section title="Who is this for?">
                <div className="rounded-xl bg-muted/50 p-4 sm:p-5">
                  <div className="flex items-start gap-3">
                    <div className="flex size-10 shrink-0 items-center justify-center rounded-full bg-orange-100 text-orange-600">
                      <Heart className="size-5" aria-hidden />
                    </div>
                    <div className="min-w-0">
                      {cd.beneficiary.name && (
                        <p className="font-semibold text-foreground">{cd.beneficiary.name}</p>
                      )}
                      <p className="text-sm text-muted-foreground">{beneficiaryTypeLabel}</p>
                      {cd.beneficiary.ngoName && (
                        <p className="mt-0.5 text-sm text-muted-foreground">
                          via{' '}
                          <span className="font-medium">{cd.beneficiary.ngoName}</span>
                          {cd.beneficiary.ngoRegistrationNo && (
                            <span className="ml-1 text-xs text-muted-foreground/70">
                              (Reg: {cd.beneficiary.ngoRegistrationNo})
                            </span>
                          )}
                        </p>
                      )}
                      {cd.beneficiary.description && (
                        <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
                          {cd.beneficiary.description}
                        </p>
                      )}
                    </div>
                  </div>
                </div>
              </Section>
            )}

            {/* 80G Documents */}
            {is80G && cd.taxConfig.certificateUrl && (
              <Section title="Tax Exemption Documents">
                <div className="flex items-center justify-between rounded-xl border border-border bg-card p-4">
                  <div className="flex items-center gap-3">
                    <div className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-emerald-100 text-emerald-600">
                      <Shield className="size-5" aria-hidden />
                    </div>
                    <div>
                      <p className="text-sm font-medium text-foreground">80G Certificate</p>
                      {cd.taxConfig.certificateExpiry && (
                        <p className="text-xs text-muted-foreground">
                          Valid till{' '}
                          {new Date(cd.taxConfig.certificateExpiry).toLocaleDateString('en-IN', {
                            day: 'numeric', month: 'long', year: 'numeric',
                          })}
                        </p>
                      )}
                    </div>
                  </div>
                  <a
                    href={cd.taxConfig.certificateUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className={marketingButton({ variant: 'outline', size: 'sm' })}
                  >
                    View <ExternalLink className="ml-1.5 size-3.5" aria-hidden />
                  </a>
                </div>
              </Section>
            )}

            {/* Organizer */}
            <Section title="Fundraiser Organizer">
              <div className="rounded-xl border border-border bg-card p-4 sm:p-5">
                <div className="flex items-start gap-4">
                  <div className="flex size-12 shrink-0 items-center justify-center rounded-full bg-muted font-bold text-lg text-muted-foreground">
                    {cd.organizer.name.charAt(0).toUpperCase() || '?'}
                  </div>
                  <div className="min-w-0">
                    <p className="font-semibold text-foreground">{cd.organizer.name}</p>
                    <p className="text-sm text-muted-foreground">{cd.organizer.email}</p>
                    {cd.organizer.phone && (
                      <p className="text-sm text-muted-foreground">{cd.organizer.phone}</p>
                    )}
                    {cd.organizer.website && (
                      <a
                        href={cd.organizer.website}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="mt-1 inline-flex items-center gap-1 text-sm text-action hover:underline"
                      >
                        {cd.organizer.website.replace(/^https?:\/\//, '')}
                        <ExternalLink className="size-3" aria-hidden />
                      </a>
                    )}
                  </div>
                </div>
              </div>
            </Section>
          </div>

          {/* ── Right sticky sidebar (desktop only) ───────────────────────────── */}
          <div className="hidden lg:block">
            <div className="sticky top-24 flex flex-col gap-5">
              {/* Progress + stats */}
              <div className="rounded-2xl border border-border bg-card p-5 shadow-sm">
                <ProgressBlock
                  totalRaisedPaise={totalRaisedPaise}
                  goalRupees={goalRupees}
                  donorCount={donorCount}
                  days={days}
                  progress={progress}
                  showGoal={cd.goal.showGoalAmount}
                />
              </div>

              {/* Donation widget */}
              <CampaignDetailClient
                settings={clientSettings}
                campaignSlug={slug}
                campaignTitle={cd.basics.title}
              />
            </div>
          </div>
        </div>
        <div className="py-8 text-center">
          <ReportButton targetType="campaign" targetId={slug} label="Report this campaign" />
        </div>
      </Container>
    </HomeShell>
  )
}

// ─── Sub-components ───────────────────────────────────────────────────────────

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section>
      <h2 className="mb-4 text-lg font-semibold text-foreground">{title}</h2>
      {children}
    </section>
  )
}

interface ProgressBlockProps {
  totalRaisedPaise: number
  goalRupees:       number | null
  donorCount:       number
  days:             number
  progress:         number
  showGoal:         boolean
}

function ProgressBlock({
  totalRaisedPaise, goalRupees, donorCount, days, progress, showGoal,
}: ProgressBlockProps) {
  return (
    <div>
      <p className="text-2xl font-bold text-foreground">
        {formatRupees(totalRaisedPaise)}
        {showGoal && goalRupees && (
          <span className="ml-1.5 text-sm font-normal text-muted-foreground">
            raised of ₹{goalRupees.toLocaleString('en-IN')} goal
          </span>
        )}
      </p>

      {showGoal && goalRupees && (
        <div className="mt-3 h-2 w-full overflow-hidden rounded-full bg-muted">
          <div
            className="h-full rounded-full bg-orange-500 transition-all duration-700"
            style={{ width: `${progress}%` }}
          />
        </div>
      )}

      <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-3">
        <StatItem
          icon={<Users className="size-4" aria-hidden />}
          value={donorCount.toLocaleString('en-IN')}
          label="donors"
        />
        <StatItem
          icon={<Calendar className="size-4" aria-hidden />}
          value={String(days)}
          label={days === 1 ? 'day left' : 'days left'}
        />
        {showGoal && goalRupees && (
          <StatItem
            icon={<Target className="size-4" aria-hidden />}
            value={`${progress}%`}
            label="funded"
          />
        )}
      </div>
    </div>
  )
}

function StatItem({
  icon, value, label,
}: {
  icon:  React.ReactNode
  value: string
  label: string
}) {
  return (
    <div className="flex items-center gap-2">
      <span className="text-muted-foreground">{icon}</span>
      <div>
        <p className="text-base font-semibold leading-tight text-foreground">{value}</p>
        <p className="text-xs text-muted-foreground">{label}</p>
      </div>
    </div>
  )
}
