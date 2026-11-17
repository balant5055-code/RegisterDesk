'use client'

import {
  AttendeePageHeader, ListSkeleton, ErrorState, EmptyState, LoadMoreButton, useAttendeeList,
} from '@/components/attendee/ui'
import { RegistrationTable, RegistrationCards } from '@/components/attendee/RegistrationList'
import type { AttendeeRegistration } from '@/lib/attendee/data'

// M1-5: amount, payment and refund details (server-computed with the shared paymentDisplay
// rules), a ticket link only for a ticket M0 deems valid, and stacked cards below `lg`.
// Loading, error, empty and Load more are unchanged.

export default function AttendeeRegistrationsPage() {
  const { items, loading, error, reload, loadMore, hasMore, loadingMore, loadMoreError } = useAttendeeList<AttendeeRegistration>('/api/attendee/registrations')

  return (
    <div>
      <AttendeePageHeader title="Registrations" subtitle="Every event you've registered for." />

      {loading ? <ListSkeleton />
        : error ? <ErrorState message={error} onRetry={reload} />
        : !items || (items.length === 0 && !hasMore) ? <EmptyState title="No registrations yet" hint="When you register for an event, it will show up here." />
        : (
          <>
          <RegistrationTable items={items} />
          <RegistrationCards items={items} />
          <LoadMoreButton hasMore={hasMore} loading={loadingMore} error={loadMoreError} onClick={loadMore} />
          </>
        )}
    </div>
  )
}
