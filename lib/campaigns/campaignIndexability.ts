// ─── Which donation campaigns search engines may index (RD-SEO-8B · SEO-15) ──────
//
// The ONE rule for a campaign page's robots directive, and the values the sitemap's campaign
// query filters on — so the page and the sitemap cannot disagree about a campaign.
//
//   indexable = status 'active' AND visibility 'public'   → index, follow; listed in the sitemap
//   private   = visibility 'private' (any status)          → noindex, nofollow (unchanged, RD-SEO-02)
//   otherwise = paused, ended, or any status / visibility this rule does not recognise
//                                                          → noindex, follow; never listed
//
// Before this, every non-private campaign page was indexable, so a paused or ended campaign kept
// its search entry while the sitemap (active + public only) had already dropped it. Unknown values
// fail CLOSED (noindex): a new status added later is not indexable until someone decides it is.
//
// NOT an access rule. Cancelled and taken-down campaigns, and campaigns whose linked event is not
// public, are 404'd by app/campaign/[slug]/layout.tsx and never reach this; a paused or ended
// campaign stays fully viewable (the donation flow decides separately whether it accepts money).
// Pure: no Firestore, no I/O.

export const CAMPAIGN_INDEXABLE_STATUS = 'active'
export const CAMPAIGN_INDEXABLE_VISIBILITY = 'public'

export interface CampaignIndexSubject {
  status?:     unknown
  visibility?: unknown
}

/** True only for an active, public campaign — the set the sitemap lists. */
export function isIndexableCampaign(c: CampaignIndexSubject | null | undefined): boolean {
  return !!c && c.status === CAMPAIGN_INDEXABLE_STATUS && c.visibility === CAMPAIGN_INDEXABLE_VISIBILITY
}

/** The campaign page's robots directive (undefined = the site default: index, follow). */
export function campaignRobots(c: CampaignIndexSubject | null | undefined): { index: boolean; follow: boolean } | undefined {
  if (c?.visibility === 'private') return { index: false, follow: false }
  return isIndexableCampaign(c) ? undefined : { index: false, follow: true }
}

// ─── RD-SEO-8C · may the page ADVERTISE a donation (schema.org DonateAction)? ─────────────────
//
// The markup may claim "you can donate here" only when the server would actually take the money.
// app/api/donations/create-order refuses unless the campaign is PUBLIC and ACTIVE (and not taken
// down, and its linked event is public — both of which already 404 the page itself, in the
// layout, before this is ever asked). So a paused, ended, private or unknown campaign publishes no
// DonateAction. And a campaign whose stored donation settings leave no way to give an amount — no
// suggested amount and no custom amount — offers nothing to act on either. A campaign stored with
// NO settings record uses the page's defaults (custom amount allowed), as the donate widget does.
// This reads the rules; it changes none of them: donation handling is untouched.

export interface CampaignDonationSubject extends CampaignIndexSubject {
  donationSettings?: {
    amounts?: { suggestedAmountsRupees?: unknown; allowCustomAmount?: unknown } | null
  } | null
}

export function campaignAcceptsDonations(c: CampaignDonationSubject | null | undefined): boolean {
  if (!isIndexableCampaign(c)) return false
  const amounts = c?.donationSettings?.amounts
  if (!c?.donationSettings || !amounts) return true
  const suggested = Array.isArray(amounts.suggestedAmountsRupees)
    && amounts.suggestedAmountsRupees.some(a => typeof a === 'number' && a > 0)
  return suggested || amounts.allowCustomAmount === true
}
