'use client'

// RD-MEDIA-01 · The upload queue executor.
//
// Drives, per photo: compress in the browser → ask the server for signed PUT URLs → PUT each
// rendition directly to object storage → register the metadata.
//
// The RULES live in utils/queueMachine.ts (pure, unit-tested). This hook only performs I/O
// and applies those rules, so the hard part is verifiable without a browser.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useAuth } from '@/components/auth/AuthProvider'
import {
  MAX_CONCURRENT_UPLOADS, countByState, nextState, queueProgressPercent,
  type ProgressStage, type QueueAction, type UploadItemState,
} from '@/features/media-studio/utils/queueMachine'
import { UploadTimings, reportTimings } from '@/features/media-studio/utils/uploadTimings'
import { hashBytes, processImage, type PreparedOverlay } from '@/features/media-studio/utils/browserImage'
import { putRendition } from '@/features/media-studio/utils/renditionPut'
import { prepareOverlay } from '@/features/photo-branding/utils/prepareOverlay'
import type { BrandingStyle } from '@/features/photo-branding/utils/artworkSpec'
import type { CompressionProfile } from '@/features/media-studio/utils/compressionProfiles'
import type { MediaRendition } from '@/features/media-studio/types'
import {
  UploadRequestError, classifyUploadError, formatUploadFailure, summariseFailures,
  type UploadFailure,
} from '@/features/media-studio/utils/uploadErrors'
import { assignSlots, newUploadSessionId } from '@/features/media-studio/utils/uploadSession'
import { createSerialRunner } from '@/features/media-studio/utils/serialRunner'
import type { DuplicateMatch, DuplicateScan } from '@/features/media-studio/utils/duplicates'
import { scanDuplicatesInChunks } from '@/features/media-studio/utils/duplicateScanClient'
import { REQUEST_TIMEOUT_MS, throwIfAborted, withTimeout } from '@/features/media-studio/utils/requestSignals'
import type { PrepareUploadResponse } from '@/app/api/organizer/media-studio/uploads/prepare/route'
import type { CompleteUploadResponse } from '@/app/api/organizer/media-studio/uploads/complete/route'

const API = '/api/organizer/media-studio'

/**
 * MC-10.5 · Turns a non-OK response into an error that still knows what the server said.
 *
 * Reads the body ONCE — a Response body can only be consumed once, and the previous code
 * parsed it solely to pull `error` out and discard the rest.
 */
async function requestError(res: Response, fallback: string): Promise<UploadRequestError> {
  const body = await res.json().catch(() => null) as Record<string, unknown> | null
  const message = typeof body?.error === 'string' ? body.error : fallback
  const code    = typeof body?.code  === 'string' ? body.code  : null
  return new UploadRequestError(message, res.status, code, body)
}

export interface QueueItem {
  id:       string
  file:     File
  state:    UploadItemState
  error:    string | null
  /**
   * RD-MEDIA-03: the classified failure, so the UI can say WHY and WHAT TO DO rather than
   * repeating "Upload failed." for six unrelated causes.
   */
  failure:  UploadFailure | null
  /** Bytes actually stored once complete. */
  storedBytes: number
  checksum: string | null
  /**
   * RD-MEDIA-PERF-03 · the pipeline stage last COMPLETED, or null before anything has.
   *
   * Drives both the per-photo checklist and the weighted progress bar. Without it an item
   * showed "processing" from the moment work began until it finished — one label covering
   * the decode, three encodes, the prepare call, three PUTs and the complete call.
   */
  stage: ProgressStage | null
  /**
   * MC-10.2 · The credit slot this photo uploads into.
   *
   * Assigned once, at `start`, and never reassigned — a retry reuses it, which is what makes
   * the retry land on the same derived assetId instead of consuming a second slot. Null
   * until the item has been through `start`, and harmless when credits are switched off:
   * `/uploads/prepare` ignores all three fields in that case.
   */
  sessionId:    string | null
  slotIndex:    number | null
  sessionSlots: number | null
  /**
   * MS-FINAL-01 · The sha256 of the ORIGINAL bytes, computed in the pre-flight scan.
   *
   * Kept so `processImage` does not hash the same file a second time: the scan already read
   * and digested every byte, and re-doing it over a 3,000-photo folder is minutes of CPU for
   * an answer we already have.
   */
  checksumPrecomputed: string | null
  /**
   * The already-stored photo this one matches, or null. Set only on items in the
   * `duplicate` state — the existing state, driven for the first time here.
   */
  duplicateOf: DuplicateMatch['existing'] | null
  /** PH-08 — the organizer chose "Upload them anyway": never flagged as a duplicate again. */
  duplicateAllowed: boolean
  /** PH-07 — bumped by Retry, so a running driver dispatches the retried photo again. */
  attempt: number
}

/**
 * RD-PHOTO-03 · What the run needs in order to brand.
 *
 * Deliberately NOT a decoded bitmap: the queue fetches and decodes it once, at the start of
 * `drive`, and closes it at the end. A caller handing over a bitmap would have to own that
 * lifetime across pause, resume, retry and cancel.
 */
export interface BrandingSource {
  eventId: string
  style:   BrandingStyle
}

export interface UploadTarget {
  /**
   * MS-FINAL-01 · Required by the duplicate scan, which searches within ONE event — the
   * same photo in two different events is two legitimate uploads.
   */
  eventId:   string
  galleryId: string
  albumId:   string | null
  profile:   CompressionProfile
  plan:      { keepOriginal: boolean; generateMedium: boolean; generateThumbnail: boolean }
  /** Null when this event has no branding, or branding is switched off. */
  branding:  BrandingSource | null
}

export interface UploadQueue {
  items:    QueueItem[]
  running:  boolean
  paused:   boolean
  progress: number
  counts:   ReturnType<typeof countByState>
  /** Every distinct failure cause in the queue, most common first. */
  failures: ReturnType<typeof summariseFailures>
  /**
   * True from Cancel until the upload driver has finished cleaning up the cancelled photos: each
   * aborted photo releases its own still-pending reservation, which returns its paid photo-capacity
   * unit at once (a photo the server had already stored is kept and shown as completed).
   */
  releasing: boolean
  /** MS-FINAL-01 · True while the pre-flight duplicate scan is hashing and asking. */
  scanning:  boolean
  /** PH-11 — the last duplicate scan could not be completed; photos were not checked for duplicates. */
  duplicateScanFailed: boolean
  add:      (files: File[]) => void
  /**
   * Applies the organizer's decision to EVERY item currently in the `duplicate` state.
   *
   * 'upload' re-queues them (they then get slots like any other photo); 'skip' cancels them,
   * which is terminal and costs no credits. Nothing else in the queue is touched.
   */
  resolveDuplicates: (decision: 'upload' | 'skip') => void
  start:    (target: UploadTarget) => void
  pause:    () => void
  resume:   () => void
  retryFailed: () => void
  cancelAll:   () => void
  clear:    () => void
}

let seq = 0
const nextId = () => `q${++seq}`

export function useUploadQueue(): UploadQueue {
  const { getToken } = useAuth()
  const [items,   setItems]   = useState<QueueItem[]>([])
  const [running, setRunning] = useState(false)
  const [paused,  setPaused]  = useState(false)
  const [releasing, setReleasing] = useState(false)
  const [scanning,  setScanning]  = useState(false)
  const [duplicateScanFailed, setDuplicateScanFailed] = useState(false)

  // Refs mirror state for the async driver: reading `items` from a closure would see a
  // stale snapshot mid-run.
  const itemsRef  = useRef<QueueItem[]>([])
  const pausedRef = useRef(false)
  const abortRef  = useRef(false)
  /** PH-04 — the running driver's cancellation; aborting it aborts every request in flight. */
  const runAbortRef = useRef<AbortController | null>(null)

  // PH-19 — leaving the page mid-upload abandons photos in flight; the browser asks first.
  useEffect(() => {
    if (!running) return
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = '' }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [running])

  /**
   * PH-01 / PH-10 — every API call asks for the ID token AT CALL TIME (the SDK refreshes an expiring
   * token), and carries the run's cancellation plus a timeout.
   */
  const authedFetch = useCallback(async (url: string, init: RequestInit, cancel: AbortSignal | null) => {
    const token = await getToken()
    if (!token) {
      throw new UploadRequestError('Your session has expired. Sign in again to continue uploading.', 401, 'AUTH_REQUIRED', null)
    }
    const timed = withTimeout(cancel, REQUEST_TIMEOUT_MS)
    try {
      return await fetch(url, {
        ...init,
        headers: { ...(init.headers as Record<string, string> | undefined), Authorization: `Bearer ${token}` },
        signal: timed.signal,
      })
    } finally {
      timed.done()
    }
  }, [getToken])

  /**
   * PH-05 — give an unfinished reservation's capacity unit back. `pendingOnly` makes the server
   * refuse when the photo is already READY (its completion committed but the response was lost),
   * and that answer is the truth this queue needs: the photo is stored.
   * Never cancellable: it runs exactly when a cancellation has happened.
   */
  const releaseReservation = useCallback(async (assetId: string): Promise<'released' | 'ready' | 'unknown'> => {
    try {
      const res = await authedFetch(`${API}/assets/${encodeURIComponent(assetId)}?pendingOnly=1`, { method: 'DELETE' }, null)
      if (res.ok) return 'released'
      const body = await res.json().catch(() => null) as { code?: unknown; status?: unknown } | null
      return res.status === 409 && body?.code === 'ASSET_NOT_PENDING' && body.status === 'ready' ? 'ready' : 'unknown'
    } catch {
      return 'unknown'
    }
  }, [authedFetch])

  // ── MC-10.4 · restarting the driver ────────────────────────────────────────
  // The upload target of the current run. Resume needs it, and asking the caller to hand it
  // back would change this hook's public API for every consumer — the target has not changed,
  // so remembering it is both smaller and more honest than re-passing it.
  const targetRef = useRef<UploadTarget | null>(null)
  // Serialises driver runs. See utils/serialRunner.ts: a Resume pressed while the previous
  // driver is still winding down must wait for it, never race it.
  const runSerially = useRef(createSerialRunner()).current

  // Synced in an effect, never during render: writing a ref while rendering is a React
  // violation and can leave the driver reading a value the UI never committed.
  useEffect(() => { itemsRef.current = items }, [items])

  const setItemState = useCallback((id: string, action: QueueAction, patch?: Partial<QueueItem>) => {
    setItems(prev => prev.map(it => {
      if (it.id !== id) return it
      const next = nextState(it.state, action)
      // An illegal transition leaves the item untouched rather than forcing a state — the
      // machine is the authority.
      return next ? { ...it, state: next, ...patch } : it
    }))
  }, [])

  /**
   * Records the stage a photo has reached.
   *
   * Separate from `setItemState` on purpose: a stage change is not a state-machine
   * transition, and routing it through `nextState` would either be refused or would have to
   * loosen the machine. The machine stays closed; the stage is presentation.
   */
  const setItemStage = useCallback((id: string, stage: ProgressStage) => {
    setItems(prev => prev.map(it => (it.id === id ? { ...it, stage } : it)))
  }, [])

  const add = useCallback((files: File[]) => {
    setItems(prev => [
      ...prev,
      ...files.map(file => ({
        id: nextId(), file, state: 'queued' as UploadItemState,
        error: null, failure: null, storedBytes: 0, checksum: null, stage: null,
        sessionId: null, slotIndex: null, sessionSlots: null,
        checksumPrecomputed: null, duplicateOf: null, duplicateAllowed: false, attempt: 0,
      })),
    ])
  }, [])

  /** One photo, end to end. */
  const runItem = useCallback(async (
    item: QueueItem, target: UploadTarget, overlay: PreparedOverlay | null,
    timings: UploadTimings, signal: AbortSignal,
  ) => {
    setItemState(item.id, 'start')

    // 1. Read once, checksum those bytes, decode them, then compress + brand. Every stage is
    //    measured and announced, so the UI can name what is happening (RD-MEDIA-PERF-03).
    setItemState(item.id, 'beginProcessing')

    let mark = performance.now()
    const processed = await processImage(
      item.file, target.profile, target.plan, overlay,
      stage => {
        // Entering `stage` means the previous one just finished.
        const end = performance.now()
        if (stage !== 'read') {
          const prev: ProgressStage =
            stage === 'checksum' ? 'read' : stage === 'decode' ? 'checksum' : 'decode'
          timings.record({ stage: prev, start: mark, end })
          setItemStage(item.id, prev)
        }
        mark = end
      },
      // MS-FINAL-01 · the pre-flight scan already digested these bytes; `processImage`
      // skips its own hash rather than repeating it.
      item.checksumPrecomputed,
    )
    timings.record({ stage: 'encode', start: mark, end: performance.now() })
    setItemStage(item.id, 'encode')
    // PH-04 — cancelled while compressing: stop before any reservation exists.
    throwIfAborted(signal)

    // 2. Ask the server for one signed PUT URL per rendition. The server validates type and
    //    size and chooses the key — the browser never picks a path.
    const prepareRes = await timings.measure('prepare', () => authedFetch(`${API}/uploads/prepare`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        galleryId: target.galleryId,
        albumId:   target.albumId,
        renditions: processed.renditions.map(r => ({
          rendition: r.rendition, mimeType: r.mimeType, size: r.blob.size,
        })),
        // Task 1.1 P2 · the profile these renditions were encoded with. The server binds it to the
        // reservation and checks the stored JPEGs against it at /complete.
        profileId: target.profile.id,
        // MC-10.2 · The credit slot. Required by the server whenever `creditsEnabled` is on,
        // and ignored by it when off — so these are sent unconditionally rather than gated on
        // a flag the client would have to fetch and could read staler than the server's own.
        //
        // The values come off the ITEM, assigned once at `start`. Computing a slot here, at
        // dispatch time, would hand a retry a different index and so a different assetId —
        // a second slot consumed for one photo.
        sessionId:    item.sessionId,
        slotIndex:    item.slotIndex,
        sessionSlots: item.sessionSlots,
      }),
      // PH-04 — NOT cancellable (timeout only): an aborted prepare whose reservation the server had
      // already committed would leave a paid unit held with no assetId to release. Cancel waits for
      // this short call, then `putAndComplete` stops at once and the reservation is released below.
    }, null))
    if (!prepareRes.ok) {
      // MC-10.5 · the WHOLE refusal, not just its sentence. A 402 carries the credits
      // required and available, and flattening it to a string threw those away — which is
      // how running out of credits came to read as an unclassified failure.
      throw await requestError(prepareRes, 'The server refused this upload.')
    }
    const prepared = await prepareRes.json() as PrepareUploadResponse
    setItemStage(item.id, 'prepare')

    // RD-PHOTO-01 — the prepare above took one unit of the event's PAID photo capacity. If this photo
    // then fails, give the unit back straight away (delete the pending reservation) instead of
    // leaving it held until the 6-hour reclamation sweep; a retry prepares a fresh reservation.
    try {
      await putAndComplete(prepared)
    } catch (e) {
      // PH-05 — release ONLY a still-pending reservation. A READY answer means the completion
      // committed (its response was lost, or the request was cancelled after the server finished):
      // the photo is stored, so it is shown as completed rather than failed or re-uploaded.
      if (await releaseReservation(prepared.assetId) === 'ready') {
        const storedBytes = processed.renditions.reduce((n, r) => n + r.blob.size, 0)
        setItems(prev => prev.map(it => it.id === item.id
          ? { ...it, state: 'completed' as UploadItemState, storedBytes, checksum: processed.checksum, error: null, failure: null, stage: 'complete' }
          : it))
        return
      }
      throw e
    }

    async function putAndComplete(prepared: PrepareUploadResponse) {
    // PH-04 — cancelled while prepare was answering: the catch below releases the reservation just made.
    throwIfAborted(signal)

    // 3. PUT each rendition straight to object storage.
    const byRendition = new Map<MediaRendition, typeof processed.renditions[number]>(
      processed.renditions.map(r => [r.rendition, r]),
    )
    // RD-MEDIA-PERF-03: CONCURRENT. These are independent objects with independent signed
    // URLs — nothing ordered them except a `for…await`. Serially this was three full
    // round trips; the thumbnail and medium now ride alongside the original, so a photo's
    // upload costs roughly what its LARGEST rendition costs.
    await timings.measure('put', () => Promise.all(
      prepared.renditions.map(r => {
        const blob = byRendition.get(r.rendition)
        // P2.2A — the Media Studio-only PUT: sends `If-None-Match: *` when the URL is write-once,
        // and fails with a STRUCTURED 412 / 403. Any failure falls to the catch above, which
        // releases this reservation; a retry prepares new keys — never a second PUT to this URL.
        return blob ? putRendition(r, blob.blob, blob.blob.size, signal) : Promise.resolve()
      }),
    ))
    setItemStage(item.id, 'put')

    // 4. Register the metadata. The server HEADs every key, so a claim it cannot verify
    //    is rejected.
    throwIfAborted(signal)
    const completeRes = await timings.measure('complete', () => authedFetch(`${API}/uploads/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        assetId:   prepared.assetId,
        galleryId: target.galleryId,
        albumId:   target.albumId,
        checksum:  processed.checksum,
        profileId: target.profile.id,
        originalFilename: item.file.name,
        bytesOriginalSource: item.file.size,
        renditions: prepared.renditions.map(r => {
          const b = byRendition.get(r.rendition)
          return { rendition: r.rendition, path: r.path, width: b?.width ?? null, height: b?.height ?? null }
        }),
      }),
    }, signal))
    if (!completeRes.ok) {
      throw await requestError(completeRes, 'The upload could not be recorded.')
    }
    const done = await completeRes.json() as CompleteUploadResponse

    timings.photoCompleted()
    const stored = {
      storedBytes: done.asset.bytesStored, checksum: processed.checksum,
      error: null, failure: null, stage: 'complete' as ProgressStage,
    }
    // PH-04 — Cancel pressed after the server had already stored this photo: it IS in the
    // gallery, so the row says so instead of "cancelled".
    if (signal.aborted) {
      setItems(prev => prev.map(it => it.id === item.id ? { ...it, ...stored, state: 'completed' as UploadItemState } : it))
    } else {
      setItemState(item.id, 'succeed', stored)
    }
    }
  }, [setItemState, setItemStage, authedFetch, releaseReservation])

  /** The driver: keeps MAX_CONCURRENT_UPLOADS in flight until nothing is queued. */
  const drive = useCallback(async (target: UploadTarget) => {
    // PH-07 — a restart with nothing to do (Retry or "Upload them anyway" chained behind a run that
    // already took the photos) exits before fetching the branding overlay.
    if (!itemsRef.current.some(i => i.state === 'queued')) return
    // Used only for the overlay below; every API request fetches its own token (PH-01).
    const token = await getToken()
    if (!token) return

    setRunning(true)
    abortRef.current = false
    const controller = new AbortController()
    runAbortRef.current = controller

    // ── The overlay, ONCE for the whole run ──
    // Fetched and decoded before the first photo, reused by every one of them, released at
    // the end. Failing here aborts the run: storing unbranded photos for a branded event is
    // not recoverable, whereas a failed start is.
    let handle: Awaited<ReturnType<typeof prepareOverlay>> | null = null
    if (target.branding) {
      try {
        handle = await prepareOverlay({
          eventId: target.branding.eventId,
          style:   target.branding.style,
          token,
        })
      } catch (e) {
        const failure = classifyUploadError(e)
        setItems(prev => prev.map(it => it.state === 'queued'
          ? { ...it, state: 'failed' as UploadItemState, error: formatUploadFailure(failure), failure }
          : it))
        setRunning(false)
        if (runAbortRef.current === controller) runAbortRef.current = null
        return
      }
    }

    const timings = new UploadTimings()

    // ─── SLIDING WINDOW (RD-MEDIA-PERF-03) ─────────────────────────────────────
    // This used to be batch-and-barrier: take four, `Promise.all`, repeat. Every batch cost
    // its SLOWEST member, so with realistic size variance roughly a third of the wall clock
    // was spent with idle slots — and over 3,000 photos that is 750 barriers.
    //
    // Now a finished photo's slot is refilled immediately: `Promise.race` wakes as soon as
    // ANY in-flight photo settles.
    //
    // `dispatched` is not belt-and-braces. `itemsRef` is synced by an effect, so straight
    // after an await it can still describe a photo as `queued` that is already running —
    // which would dispatch it twice and upload it twice.
    const dispatched = new Set<string>()
    const inFlight   = new Set<Promise<void>>()

    // PH-07 — keyed by attempt, so a photo retried while this driver runs is dispatched again.
    const key = (item: QueueItem) => `${item.id}#${item.attempt}`
    const launch = (item: QueueItem) => {
      dispatched.add(key(item))
      const work = (async () => {
        try {
          await runItem(item, target, handle?.overlay ?? null, timings, controller.signal)
        } catch (e) {
          // PH-04 — a cancelled photo is already `cancelled`; its abort is not a failure.
          if (controller.signal.aborted) return
          // Classified once, here, so the queue carries a cause rather than a string the
          // UI has to guess at.
          const failure = classifyUploadError(e)
          setItemState(item.id, 'fail', { error: formatUploadFailure(failure), failure })
        }
      })()
      const tracked: Promise<void> = work.finally(() => { inFlight.delete(tracked) })
      inFlight.add(tracked)
    }

    try {
      for (;;) {
        if (abortRef.current || pausedRef.current) break

        // Refill every free slot before waiting on anything.
        let pending = itemsRef.current.filter(
          i => i.state === 'queued' && !dispatched.has(key(i)))
        while (inFlight.size < MAX_CONCURRENT_UPLOADS && pending.length > 0) {
          launch(pending[0])
          pending = pending.slice(1)
        }

        if (inFlight.size === 0) break
        // Wakes on the FIRST completion, not the last — this is the whole optimisation.
        await Promise.race([...inFlight])
      }
      // Let whatever is still running finish before the overlay is released.
      await Promise.allSettled([...inFlight])
    } finally {
      handle?.release()
      setRunning(false)
      if (runAbortRef.current === controller) runAbortRef.current = null
      reportTimings(timings)
    }
  }, [getToken, runItem, setItemState])

  /**
   * MS-FINAL-01 · The pre-flight duplicate scan. ONE hash pass, ONE request.
   *
   * Runs before slots are handed out, which is the whole point: a photo the organizer has
   * already uploaded must never open a session slot, reserve a credit or be charged for. It
   * does not have to be excluded explicitly — `assignSlots` only slots `queued` and `paused`
   * items, so moving a match into the existing `duplicate` state removes it from the batch
   * by itself.
   *
   * ═══ WHY THE HASH IS KEPT ═════════════════════════════════════════════════
   * Every byte is read and digested here. `processImage` would otherwise hash the same file
   * again during the upload, which over a large folder is minutes of CPU for an answer this
   * pass already has — so the digest is stored on the item and handed back.
   *
   * ═══ FAILURE IS NOT FATAL ═════════════════════════════════════════════════
   * If the scan cannot run, the upload proceeds. A duplicate that slips through costs one
   * duplicated photo; a scan failure that blocked the whole import would cost the organizer
   * their entire batch, and the scan is an assist, not a gate.
   */
  const scanDuplicates = useCallback(async (target: UploadTarget) => {
    // PH-08 — a photo the organizer chose to upload anyway is never re-scanned (and re-flagged);
    // PH-07 — nor is a retried one: it was checked before its first attempt.
    const pending = itemsRef.current.filter(
      i => i.state === 'queued' && i.duplicateOf === null && !i.duplicateAllowed && i.attempt === 0)
    if (pending.length === 0) return

    setScanning(true)
    setDuplicateScanFailed(false)
    try {
      // ── one hash pass ──
      const candidates: { itemId: string; checksum: string }[] = []
      const digests = new Map<string, string>()
      for (const it of pending) {
        try {
          const checksum = it.checksumPrecomputed
            ?? await hashBytes(await it.file.arrayBuffer())
          digests.set(it.id, checksum)
          candidates.push({ itemId: it.id, checksum })
        } catch {
          // An unreadable file is left to fail later, in the upload, where the error
          // machinery can classify it properly.
        }
      }
      if (candidates.length === 0) return

      // ── PH-11: in chunks the server's batch limit accepts ──
      const scan = await scanDuplicatesInChunks(candidates, async chunk => {
        try {
          const res = await authedFetch(`${API}/uploads/duplicates`, {
            method:  'POST',
            headers: { 'Content-Type': 'application/json' },
            body:    JSON.stringify({ eventId: target.eventId, candidates: chunk }),
          }, null)
          return res.ok ? { ok: true, scan: await res.json() as DuplicateScan } : { ok: false, status: res.status }
        } catch {
          return { ok: false, status: 0 }
        }
      })
      // Still an assist, not a gate — but the organizer is told their photos were not checked.
      if (!scan) { setDuplicateScanFailed(true); return }

      // An intra-batch repeat is a duplicate too — the organizer picked the same file twice,
      // or the folder holds a copy. The scanner already keeps the first occurrence fresh.
      const matched = new Map<string, DuplicateMatch['existing']>()
      for (const m of [...scan.matches, ...scan.intraBatch]) matched.set(m.itemId, m.existing)

      const next = itemsRef.current.map(it => {
        const checksum = digests.get(it.id) ?? it.checksumPrecomputed
        const hit      = matched.get(it.id)
        if (!hit) return checksum ? { ...it, checksumPrecomputed: checksum } : it
        const state = nextState(it.state, 'markDuplicate')
        return state
          ? { ...it, state, checksumPrecomputed: checksum ?? null, duplicateOf: hit }
          : it
      })
      // Written synchronously as well as through state: `ensureSlots` runs next and reads
      // `itemsRef`, and the effect that syncs it has not run yet.
      itemsRef.current = next
      setItems(next)
    } finally {
      setScanning(false)
    }
  }, [authedFetch])

  /**
   * MC-10.2 · Gives every un-slotted queued photo a credit slot, under ONE new session.
   *
   * MC-10.4 · Shared by `start` AND `resume`. Resume needs it because photos can be added
   * to the queue while it is paused: those arrive with no slot, and dispatching them would
   * fail closed with HTTP 400 once credits are enabled. Items that already hold a slot are
   * skipped, so a resumed photo keeps the sessionId, slotIndex and derived assetId it
   * started with.
   */
  const ensureSlots = useCallback(() => {
    // A pure resume or retry assigns nothing, and the session id minted here is simply
    // discarded: the server opens a session lazily, on the first `prepare` that names it,
    // so an id that never reaches the server holds no credits and leaves nothing to reclaim.
    const assignments = assignSlots(itemsRef.current, newUploadSessionId())
    if (assignments.length === 0) return

    const byId = new Map(assignments.map(a => [a.id, a]))
    const apply = (list: QueueItem[]) => list.map(it => {
      const a = byId.get(it.id)
      return a
        ? { ...it, sessionId: a.sessionId, slotIndex: a.slotIndex, sessionSlots: a.sessionSlots }
        : it
    })
    // The ref is written synchronously as well as through state: the driver starts on the
    // next line and reads `itemsRef`, but the effect that syncs it has not run yet — without
    // this, every photo in the batch would be dispatched with a null slot and rejected.
    // Safe here because this runs from an event handler, not render.
    itemsRef.current = apply(itemsRef.current)
    setItems(apply)
  }, [])

  const start = useCallback((target: UploadTarget) => {
    pausedRef.current = false
    setPaused(false)
    targetRef.current = target

    // MS-FINAL-01 · Ordering is the whole feature: SCAN, then slot, then drive.
    //
    // Slots are credit allocations. Handing one to a photo about to be recognised as a
    // duplicate would reserve — and, once settled, charge for — a photo that never
    // uploads. Because the scan moves matches into the `duplicate` state and
    // `assignSlots` only slots `queued` and `paused` items,
    // the exclusion needs no special case.
    //
    // All three run inside ONE serial step, so a second Start cannot interleave its scan
    // with another run's slot assignment.
    void runSerially(async () => {
      await scanDuplicates(target)
      ensureSlots()
      await drive(target)
    })
  }, [drive, runSerially, ensureSlots, scanDuplicates])

  const pause = useCallback(() => {
    pausedRef.current = true
    setPaused(true)
    setItems(prev => prev.map(it =>
      it.state === 'queued' ? { ...it, state: nextState('queued', 'pause') ?? it.state } : it))
  }, [])

  const resume = useCallback(() => {
    pausedRef.current = false
    setPaused(false)

    // MC-10.4 · Re-queue the parked photos, then RESTART THE DRIVER.
    //
    // The restart is the fix. `drive` does not pause — it exits: the dispatch loop breaks on
    // `pausedRef`, the remaining in-flight photos are awaited, and the function returns. So
    // clearing the flag and re-queueing, which is all this did before, left the items ready
    // and nobody to run them. Resume was clickable, changed state, and uploaded nothing.
    //
    // Items already `completed` are untouched: `drive` dispatches only `queued` ones, so
    // nothing re-uploads. Photos still in flight when Pause was pressed were never parked —
    // `pause` moves only `queued` items — so they ran to completion under the previous driver.
    const next = itemsRef.current.map(it =>
      it.state === 'paused' ? { ...it, state: nextState('paused', 'resume') ?? it.state } : it)
    // Written synchronously as well as through state, for the same reason `start` does it:
    // the driver reads `itemsRef` and the effect that syncs it has not run yet.
    itemsRef.current = next
    setItems(prev => prev.map(it =>
      it.state === 'paused' ? { ...it, state: nextState('paused', 'resume') ?? it.state } : it))

    // Photos can be added while the queue is paused, and those arrive with no slot. Existing
    // items are skipped, so nothing already in flight or already uploaded is renumbered.
    //
    // MS-FINAL-01 · Deliberately no duplicate re-scan. Resume continues a batch that was
    // already scanned; re-hashing every file to re-answer an answered question would make
    // Resume slower than Start for no benefit. A photo ADDED while paused is scanned on the
    // next Start — the same moment it would get a slot.
    ensureSlots()

    const target = targetRef.current
    // Null only if Resume were somehow reachable before a first Start. The button renders
    // only while paused, which requires a run, but a missing target must not throw.
    if (target) void runSerially(() => drive(target))
  }, [drive, runSerially, ensureSlots])

  /**
   * PH-07 / PH-08 — photos re-queued WHILE A RUN IS GOING belong to that run: its driver dispatches
   * them (by attempt), and this chained restart only covers a driver that was just finishing. An
   * IDLE queue is never restarted here — that would reuse the previous run's destination; the page
   * starts it through its own Start path (current gallery, branding and capacity gate).
   */
  const restartDriver = useCallback(() => {
    const target = targetRef.current
    if (target && runAbortRef.current) void runSerially(() => drive(target))
  }, [drive, runSerially])

  const retryFailed = useCallback(() => {
    const apply = (list: QueueItem[]) => list.map(it =>
      it.state === 'failed'
        ? { ...it, state: nextState('failed', 'retry') ?? it.state, error: null, failure: null, stage: null, attempt: it.attempt + 1 }
        : it)
    // Written synchronously as well as through state: a running driver reads `itemsRef`.
    itemsRef.current = apply(itemsRef.current)
    setItems(apply)
    restartDriver()
  }, [restartDriver])

  /**
   * MS-FINAL-01 · Applies one decision to every item currently in the `duplicate` state.
   *
   * Uses the machine's existing transitions — `resolveDuplicate` back to
   * `queued`, or `cancel` — so no new state and no new rule appears.
   * Items in any other state are untouched, which is what stops "skip all duplicates" from
   * cancelling the whole queue.
   *
   * An item re-queued here has no slot (it never got one), so the next Start assigns it one
   * like any other fresh photo.
   */
  const resolveDuplicates = useCallback((decision: 'upload' | 'skip') => {
    const action: QueueAction = decision === 'upload' ? 'resolveDuplicate' : 'cancel'
    const apply = (list: QueueItem[]) => list.map(it => {
      if (it.state !== 'duplicate') return it
      const next = nextState(it.state, action)
      // On 'upload' the match is cleared so the item is not re-flagged; on 'skip' it is
      // kept, because a cancelled row still has to explain itself in the queue.
      return next
        ? {
            ...it, state: next,
            duplicateOf: decision === 'upload' ? null : it.duplicateOf,
            duplicateAllowed: decision === 'upload' ? true : it.duplicateAllowed,
          }
        : it
    })
    itemsRef.current = apply(itemsRef.current)
    setItems(apply)
    // PH-08 — "Upload them anyway" uploads them now, not on a Start that would re-scan them.
    if (decision === 'upload') restartDriver()
  }, [restartDriver])

  /**
   * PH-04 — Cancel aborts every request in flight (prepare, the PUTs, complete). Each aborted photo
   * then releases its own pending reservation inside `runItem`, which gives its paid capacity unit
   * back at once; a photo the server had already stored is shown as completed. `releasing` stays
   * true until the driver has finished that clean-up. (The retired Media Credits session release is
   * gone: the server no longer issues sessions.)
   */
  const cancelAll = useCallback(() => {
    abortRef.current = true
    runAbortRef.current?.abort()
    // Review P3-2 — a cancelled queue is no longer paused; otherwise a later Retry would re-queue
    // into a driver that exits at once on the stale pause flag.
    pausedRef.current = false
    setPaused(false)
    setItems(prev => prev.map(it =>
      nextState(it.state, 'cancel') ? { ...it, state: 'cancelled' as UploadItemState } : it))
    setReleasing(true)
    void runSerially(async () => { setReleasing(false) })
  }, [runSerially])

  const clear = useCallback(() => {
    abortRef.current = true
    // PH-27 — clearing never leaves uploads running unseen: they are cancelled (and released) too.
    runAbortRef.current?.abort()
    setItems([])
  }, [])

  // RD-MEDIA-PERF-03: computed ONCE per items change, not on every render.
  //
  // These four ran in the hook body, so every consumer render allocated four arrays and made
  // four full passes over the queue. With three state updates per photo that is 9,000 renders
  // for a 3,000-photo import — the O(n²) the audit found.
  const derived = useMemo(() => {
    const states: UploadItemState[] = []
    const stages: (ProgressStage | null)[] = []
    const failures: UploadFailure[] = []
    for (const it of items) {
      states.push(it.state)
      stages.push(it.stage)
      if (it.failure) failures.push(it.failure)
    }
    return {
      progress: queueProgressPercent(states, stages),
      counts:   countByState(states),
      failures: summariseFailures(failures),
    }
  }, [items])

  return {
    items, running, paused, releasing, scanning, duplicateScanFailed,
    resolveDuplicates,
    progress: derived.progress,
    counts:   derived.counts,
    failures: derived.failures,
    add, start, pause, resume, retryFailed, cancelAll, clear,
  }
}
