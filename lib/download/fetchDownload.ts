// PL-A8 · P3-3 — ONE client-side "fetch a file and save it" path that never fails silently.
//
// Four finance export buttons (organizer settlements, transactions, communication-wallet ledger, campaign donations)
// each did `if (!res.ok) return` — a 403 / 500 / expired session ended with the spinner stopping and NOTHING else —
// and a network error escaped as an unhandled rejection. This returns the outcome instead, with the server's own
// `{ error }` message when it sent one, so the caller can show it and offer a retry. Pure except for the injected
// `fetch` / `save` (defaults: the browser's), so it is unit-testable without a DOM.

export type DownloadOutcome = { ok: true; filename: string } | { ok: false; error: string; status: number | null }

export interface DownloadDeps {
  fetch: (url: string, init: RequestInit) => Promise<Response>
  save: (blob: Blob, filename: string) => void
}

/** The browser's save: an object URL on a temporary <a download>. */
export function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  URL.revokeObjectURL(url)
}

/** The filename from a Content-Disposition header, else the fallback. */
export function filenameFrom(disposition: string | null, fallback: string): string {
  const m = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(disposition ?? '')
  if (!m) return fallback
  try { return decodeURIComponent(m[1].trim()) || fallback } catch { return m[1].trim() || fallback }
}

/** What to tell the user for a failed response — the server's message when it gave one. */
export async function downloadErrorMessage(res: Response): Promise<string> {
  const body = await res.json().catch(() => null) as { error?: unknown } | null
  if (body && typeof body.error === 'string' && body.error.trim()) return body.error.trim()
  if (res.status === 401) return 'Your session has expired. Sign in again and retry.'
  if (res.status === 403) return 'You do not have permission to export this.'
  if (res.status === 429) return 'Too many exports in a short time. Wait a minute and retry.'
  return `The export failed (HTTP ${res.status}). Retry, or contact support if it keeps failing.`
}

export async function fetchDownload(
  url: string, opts: { token?: string | null; fallbackFilename: string },
  deps: DownloadDeps = { fetch: (u, i) => fetch(u, i), save: saveBlob },
): Promise<DownloadOutcome> {
  let res: Response
  try {
    res = await deps.fetch(url, { headers: opts.token ? { Authorization: `Bearer ${opts.token}` } : {}, cache: 'no-store' })
  } catch {
    return { ok: false, error: 'The export could not reach the server. Check your connection and retry.', status: null }
  }
  if (!res.ok) return { ok: false, error: await downloadErrorMessage(res), status: res.status }
  try {
    const blob = await res.blob()
    const filename = filenameFrom(res.headers.get('Content-Disposition'), opts.fallbackFilename)
    deps.save(blob, filename)
    return { ok: true, filename }
  } catch {
    return { ok: false, error: 'The export downloaded incompletely. Retry.', status: res.status }
  }
}
