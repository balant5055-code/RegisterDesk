// Photos V1 · PH-09 — which face the import summary rail shows. Pure, so it is testable.

import type { QueueCounts } from './queueMachine'

export type RailState = 'ready' | 'uploading' | 'paused' | 'complete'

/**
 * A paused queue is never "complete" and never "ready": its parked photos are still the
 * organizer's work, and the only safe actions are Resume and Cancel (never "Upload More", which
 * clears the queue).
 */
export function railStateFor(q: { running: boolean; paused: boolean; counts: QueueCounts }): RailState {
  if (q.paused && (q.counts.paused > 0 || q.running)) return 'paused'
  if (q.running) return 'uploading'
  return q.counts.completed > 0 && q.counts.queued === 0 ? 'complete' : 'ready'
}
