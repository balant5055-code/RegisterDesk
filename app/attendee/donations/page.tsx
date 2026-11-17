'use client'

import {
  AttendeePageHeader, ListSkeleton, ErrorState, EmptyState, LoadMoreButton, useAttendeeList,
} from '@/components/attendee/ui'
import { DonationTable, DonationCards } from '@/components/attendee/DonationList'
import type { AttendeeDonation } from '@/lib/attendee/data'

// M1-6: a "View receipt" link (the receipt page's existing signed capability, server-minted for
// this attendee's own donations), and stacked cards below `lg`. Loading, error, empty and
// Load more are unchanged.

export default function AttendeeDonationsPage() {
  const { items, loading, error, reload, loadMore, hasMore, loadingMore, loadMoreError } = useAttendeeList<AttendeeDonation>('/api/attendee/donations')

  return (
    <div>
      <AttendeePageHeader title="Donations" subtitle="Your giving history and receipts." />

      {loading ? <ListSkeleton />
        : error ? <ErrorState message={error} onRetry={reload} />
        : !items || (items.length === 0 && !hasMore) ? <EmptyState title="No donations yet" hint="Donations you make to campaigns will appear here." />
        : (
          <>
          <DonationTable items={items} />
          <DonationCards items={items} />
          <LoadMoreButton hasMore={hasMore} loading={loadingMore} error={loadMoreError} onClick={loadMore} />
          </>
        )}
    </div>
  )
}
