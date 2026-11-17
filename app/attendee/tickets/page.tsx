'use client'

import {
  AttendeePageHeader, ListSkeleton, ErrorState, EmptyState, LoadMoreButton, useAttendeeList,
} from '@/components/attendee/ui'
import { AttendeeTicketCard } from '@/components/attendee/TicketCard'
import type { AttendeeTicket } from '@/lib/attendee/data'

export default function AttendeeTicketsPage() {
  const { items, loading, error, reload, loadMore, hasMore, loadingMore, loadMoreError } = useAttendeeList<AttendeeTicket>('/api/attendee/tickets')

  return (
    <div>
      <AttendeePageHeader title="Tickets" subtitle="Download tickets for your confirmed registrations." />

      {loading ? <ListSkeleton />
        : error ? <ErrorState message={error} onRetry={reload} />
        : !items || (items.length === 0 && !hasMore) ? <EmptyState title="No tickets yet" hint="Tickets appear here once a registration is confirmed." />
        : (
          <>
          {items.length === 0 && <EmptyState title="Nothing to show here yet" hint="Load more to keep looking through your older registrations." />}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {items.map(t => <AttendeeTicketCard key={t.registrationId} ticket={t} />)}
          </div>
          <LoadMoreButton hasMore={hasMore} loading={loadingMore} error={loadMoreError} onClick={loadMore} />
          </>
        )}
    </div>
  )
}
