// Photos V1 · PH-11 — the browser's duplicate scan, sent in chunks the server accepts.
//
// The /uploads/duplicates route refuses more candidates than the event's `maxUploadBatchSize`
// (413). Sending one request for a large folder therefore switched the whole scan off. Here the
// stored-photo lookup is chunked (halving on a 413), and the result is re-assembled with the SAME
// pure `scanForDuplicates` the server uses — so within-batch repeats are found across chunks too.

import {
  scanForDuplicates, type DuplicateCandidate, type DuplicateScan, type ExistingAssetRef,
} from './duplicates'

export const DUPLICATE_SCAN_CHUNK = 500

export type DuplicateChunkResponse =
  | { ok: true; scan: DuplicateScan }
  | { ok: false; status: number }

/**
 * @returns the whole batch's scan, or null when a chunk could not be checked (the caller tells the
 *          organizer; the upload itself still proceeds).
 */
export async function scanDuplicatesInChunks(
  candidates: readonly DuplicateCandidate[],
  send: (chunk: DuplicateCandidate[]) => Promise<DuplicateChunkResponse>,
  initialChunk = DUPLICATE_SCAN_CHUNK,
): Promise<DuplicateScan | null> {
  // One lookup per distinct checksum: repeats inside the batch are resolved locally below.
  const firstByChecksum = new Map<string, DuplicateCandidate>()
  for (const c of candidates) if (!firstByChecksum.has(c.checksum)) firstByChecksum.set(c.checksum, c)
  const unique = [...firstByChecksum.values()]

  const existing: ExistingAssetRef[] = []
  let size = Math.max(1, Math.floor(initialChunk))
  let i = 0
  while (i < unique.length) {
    const chunk = unique.slice(i, i + size)
    const res = await send(chunk)
    if (!res.ok) {
      if (res.status === 413 && size > 1) { size = Math.max(1, Math.floor(size / 2)); continue }
      return null
    }
    for (const m of res.scan.matches) existing.push(m.existing)
    i += chunk.length
  }
  return scanForDuplicates(candidates, existing)
}
