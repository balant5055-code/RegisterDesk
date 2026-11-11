// RD-B5 Task 7 · the first bytes of a stored object — SERVER ONLY.
//
// The storage layer exposes no ranged read, and a Media Studio original can be 50 MB, so this asks
// for only the leading bytes through a short-lived signed READ URL with a `Range` header, and stops
// reading after them even if the store ignores the range. Nothing here changes the storage layer.
// Returns null when the bytes could not be read — callers treat that as "not verified".

import { storage } from '@/features/platform-storage'

export async function readObjectHead(path: string, bytes: number): Promise<Uint8Array | null> {
  try {
    const url = await storage.generateSignedUrl({ path, operation: 'read', expiresIn: 60 })
    const res = await fetch(url, { headers: { Range: `bytes=0-${bytes - 1}` }, cache: 'no-store' })
    if (!(res.ok || res.status === 206) || !res.body) return null
    const reader = res.body.getReader()
    const out = new Uint8Array(bytes)
    let len = 0
    while (len < bytes) {
      const { done, value } = await reader.read()
      if (done || !value) break
      const take = Math.min(value.length, bytes - len)
      out.set(value.subarray(0, take), len)
      len += take
    }
    // NOT awaited (RD-REG-DOCS-01 browser QA): inside the Next.js server the response body can be
    // a tee'd branch, and cancelling one branch only settles once every branch is cancelled — so
    // `await reader.cancel()` never returned and /complete hung until the function timed out.
    // The bytes are already in hand; asking the stream to stop is all that is needed.
    void reader.cancel().catch(() => undefined)
    return out.subarray(0, len)
  } catch {
    return null
  }
}
