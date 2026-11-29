// Photos V1 · PH-04 / PH-10 — one place that combines a run's cancellation with a per-request
// timeout. Pure and browser/Node neutral, so the upload queue's abort and timeout rules are testable.
//
// Built on a plain AbortController + timer rather than AbortSignal.any(AbortSignal.timeout()): the
// composite form can lose its timeout to garbage collection in some engines, and a timer that is
// cleared as soon as the response arrives does not linger for every finished request.

/** API calls (prepare, complete, clean-up, duplicate scan). /complete HEADs and range-reads three objects. */
export const REQUEST_TIMEOUT_MS = 60_000

/** True when `error` is the rejection of an aborted (cancelled) request, not a timeout. */
export function isAbortError(error: unknown): boolean {
  return typeof error === 'object' && error !== null
    && (error as { name?: unknown }).name === 'AbortError'
}

export interface TimedSignal {
  signal: AbortSignal
  /** Stops the timer and detaches from `cancel`. Call once the request has answered. */
  done:   () => void
}

/**
 * A signal that fires when `cancel` fires OR `timeoutMs` elapses, whichever is first.
 *
 * A timeout aborts with a `TimeoutError` ("The request timed out."), which the upload error
 * classifier reports as a timeout; a cancellation aborts with the cancel signal's own reason (an
 * `AbortError`), which the queue treats as cancelled, never as a failure.
 */
export function withTimeout(cancel: AbortSignal | null | undefined, timeoutMs: number): TimedSignal {
  const controller = new AbortController()
  const timer = setTimeout(
    () => controller.abort(new DOMException('The request timed out.', 'TimeoutError')), timeoutMs)
  const onCancel = () => controller.abort(cancel?.reason ?? new DOMException('The upload was cancelled.', 'AbortError'))
  const done = () => {
    clearTimeout(timer)
    cancel?.removeEventListener('abort', onCancel)
  }
  if (cancel?.aborted) { done(); onCancel() }
  else cancel?.addEventListener('abort', onCancel, { once: true })
  controller.signal.addEventListener('abort', () => clearTimeout(timer), { once: true })
  return { signal: controller.signal, done }
}

/** Throws the standard AbortError when `signal` has fired — used between pipeline steps. */
export function throwIfAborted(signal: AbortSignal | null | undefined): void {
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new DOMException('The upload was cancelled.', 'AbortError')
  }
}
