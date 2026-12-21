// GA-4 S2 — the certificate REGENERATION surface.
//
// THE DEFECT THIS PINS. The regenerate engine and its route shipped in "Release Phase 2" and
// then sat unreachable: `git log -S"certificates/regenerate"` across all history returned zero
// commits touching any component. An organizer could not regenerate a certificate at all, and
// the closest visible action — Issue — is idempotent per (eventId, registrationId,
// certificateType), so using it instead silently returns the OLD certificate and looks like
// success. That substitution is the single most expensive mistake available here, so it is
// asserted directly.
//
// The API client is exercised at RUNTIME with a stubbed fetch. The panel is read as TEXT,
// the idiom established by certificatePhotoCenterWiring.test.ts — this repository runs Vitest
// in the `node` environment with no jsdom and no React Testing Library.

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { makeCertApi } from '@/components/certificates/hub/api'

const read = (p: string) => readFileSync(resolve(process.cwd(), p), 'utf8')

/** Strips comments so the explanatory notes in these files are not false positives. */
function code(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '')
}

const PANEL = 'components/certificates/hub/RecipientsPanel.tsx'
const EVENT = 'k31aQSYy0LQd9JhFDUUG'
const CERT  = 'RDC-2026-19BAKP'

// ─── API client, at runtime ───────────────────────────────────────────────────

interface Call { url: string; init?: RequestInit }
const calls: Call[] = []

function stubFetch(body: unknown, ok = true) {
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    calls.push({ url, init })
    return { ok, status: ok ? 200 : 500, json: async () => body } as unknown as Response
  })
}

beforeEach(() => { calls.length = 0; vi.unstubAllGlobals() })

describe('api.regenerate targets the regeneration endpoint', () => {
  it('1 · POSTs to /certificates/regenerate for this event', async () => {
    stubFetch({ succeeded: 1, failed: 0, results: [{ certificateId: CERT, ok: true }] })
    await makeCertApi(EVENT, 'tok').regenerate([CERT])

    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe(`/api/organizer/events/${EVENT}/certificates/regenerate`)
    expect(calls[0].init?.method).toBe('POST')
  })

  it('2 · sends the ids, and keeps the original design unless told otherwise', async () => {
    stubFetch({ succeeded: 1, failed: 0, results: [{ certificateId: CERT, ok: true }] })
    await makeCertApi(EVENT, 'tok').regenerate([CERT])

    const body = JSON.parse(String(calls[0].init?.body)) as Record<string, unknown>
    expect(body).toEqual({ certificateIds: [CERT], design: 'original' })
  })

  it('2b · another design: asks for the version first, and the approved version travels with the confirmation', async () => {
    stubFetch({ designs: [], succeeded: 1, failed: 0, results: [], success: true })
    const api = makeCertApi(EVENT, 'tok')
    await api.previewReplacementDesigns([CERT])
    await api.regenerate([CERT], 'current', ['T_v2'])
    await api.reissue(CERT, 'design', undefined, ['T_v2'])
    expect(calls.map(c => JSON.parse(String(c.init?.body)))).toEqual([
      { certificateIds: [CERT], design: 'current', preview: true },
      { certificateIds: [CERT], design: 'current', approvedVersionIds: ['T_v2'] },
      { certificateId: CERT, kind: 'design', approvedVersionIds: ['T_v2'] },
    ])
  })

  it('2c · the dialog can only confirm what its Preview & approve step approved, and starts over when the design changed', () => {
    const d = read('components/certificates/hub/ReplaceDesignDialog.tsx')
    expect(d).toMatch(/const ready = !!plan && designsApproved\(plan\.designs, approved\)/)
    expect(d).toContain('disabled={!ready}')
    expect(d).toContain('<ApproveStep api={api} review={plan} approved={approved} replacing onApprove={setApproved} onRetry={again} />')
    expect(d).toContain('await onConfirm(approved, ')
    expect(d).toMatch(/if \(designNotApproved\(e\)\) again\(\); throw e/)
    expect(d).toMatch(/again = \(\) => \{ setApproved\(\[\]\); setPlan\(null\)/)
    // Nothing else in the hub may ask for another design.
    const src = code(read(PANEL))
    expect(src.match(/'design', reason, approved|'current', approved/g)).toHaveLength(2)
  })

  it('3 · NEVER calls the issue/generate endpoint', async () => {
    stubFetch({ succeeded: 1, failed: 0, results: [{ certificateId: CERT, ok: true }] })
    await makeCertApi(EVENT, 'tok').regenerate([CERT])

    // Issue is idempotent per (eventId, registrationId, certificateType) — calling it here
    // would return the existing certificate unchanged and report success.
    for (const c of calls) {
      expect(c.url).not.toMatch(/\/issue\b/)
      expect(c.url).not.toMatch(/\/generate\b/)
    }
  })

  it('11 · passes the certificate id through unchanged', async () => {
    stubFetch({ succeeded: 1, failed: 0, results: [{ certificateId: CERT, ok: true }] })
    await makeCertApi(EVENT, 'tok').regenerate([CERT])
    const body = JSON.parse(String(calls[0].init?.body)) as { certificateIds: string[] }
    expect(body.certificateIds[0]).toBe(CERT)
  })

  it('12 · sends no registrationId or participant id', async () => {
    stubFetch({ succeeded: 1, failed: 0, results: [{ certificateId: CERT, ok: true }] })
    await makeCertApi(EVENT, 'tok').regenerate([CERT])
    const raw = String(calls[0].init?.body)
    expect(raw).not.toMatch(/registrationId/i)
    expect(raw).not.toMatch(/participant/i)
  })

  it('6 · bulk sends exactly the ids given, in order', async () => {
    const ids = ['RDC-2026-AAAAAA', 'RDC-2026-BBBBBB', 'RDC-2026-CCCCCC']
    stubFetch({ succeeded: 3, failed: 0, results: ids.map(certificateId => ({ certificateId, ok: true })) })
    await makeCertApi(EVENT, 'tok').regenerate(ids)

    const body = JSON.parse(String(calls[0].init?.body)) as { certificateIds: string[] }
    expect(body.certificateIds).toEqual(ids)
  })

  it('carries the organizer Bearer token, like every other mutating call', async () => {
    stubFetch({ succeeded: 1, failed: 0, results: [{ certificateId: CERT, ok: true }] })
    await makeCertApi(EVENT, 'tok').regenerate([CERT])
    const headers = calls[0].init?.headers as Record<string, string>
    expect(headers.Authorization).toBe('Bearer tok')
  })

  it('returns the route’s own shape, including per-item failures', async () => {
    stubFetch({
      succeeded: 1, failed: 1,
      results: [
        { certificateId: 'RDC-2026-AAAAAA', ok: true },
        { certificateId: 'RDC-2026-BBBBBB', ok: false, error: 'no_active_template' },
      ],
    })
    const r = await makeCertApi(EVENT, 'tok').regenerate(['RDC-2026-AAAAAA', 'RDC-2026-BBBBBB'])
    expect(r.succeeded).toBe(1)
    expect(r.failed).toBe(1)
    expect(r.results[1].error).toBe('no_active_template')
  })
})

// ─── Panel wiring, as source ──────────────────────────────────────────────────

describe('the Recipients panel surfaces regeneration', () => {
  const src = code(read(PANEL))

  it('4 · a row action exists and opens the confirmation rather than firing immediately', () => {
    expect(src).toContain("icon('Regenerate',")
    expect(src).toContain('onRegenerate={() => setRegenerating([c.certificateId])}')
  })
  it('5 · the row action is not offered for a revoked or replaced certificate', () => {
    expect(src).toContain("{valid && icon('Regenerate',")
    expect(src).toContain('const valid = certificateStands(c)')
  })
  it('6 · the bulk action passes the selected certificate ids, within what the server takes', () => {
    expect(src).toContain('onClick={() => setRegenerating([...selected])}')
    expect(src).toContain('selected.size > MAX_REGENERATE')
    expect(src).toContain('const MAX_REGENERATE = 100')
    expect(read('app/api/organizer/events/[eventId]/certificates/regenerate/route.ts')).toContain('const MAX_PER_REQUEST = 100')
  })
  it('7 · confirmation is required — the dialog owns the only call site', () => {
    expect(src).toMatch(/<RegenerateDialog/)
    expect(src).toMatch(/onConfirm=\{design => void runRegenerate\(regenerating, design\)\}/)
    expect(src.match(/runRegenerate\(/g) ?? []).toHaveLength(2)
  })
  it('8/9 · success is derived from results[].ok, never from the HTTP status', () => {
    expect(src).toMatch(/const failures = r\.results\.filter\(x => !x\.ok\)/)
    expect(src).toMatch(/if \(failures\.length === 0\)/)
  })
  it('10 · the per-item error is surfaced', () => {
    expect(src).toMatch(/f\.error \?\? 'failed'/)
    expect(src).toContain('regenerateError(failures[0].error)')
  })
  it('does not reimplement storage, signing or artifact logic in the client', () => {
    for (const forbidden of ['signCertificateArtifact', 'uploadCertificateArtifact', 'renderCertificatePdf']) expect(src, forbidden).not.toContain(forbidden)
  })
  it('CERT-P4 · delivery is one action, through the review dialog, never a send from the panel', () => {
    expect(src).toContain('<DeliverDialog')
    expect(src).not.toMatch(/api\.emailCertificate|createEmailJob|Send all not sent/)
  })
  it('refreshes through the existing loader after regenerating', () => {
    expect(src).toMatch(/await loadFirst\(\)/)
  })
})

describe('every recipient action reports its own progress', () => {
  const src = code(read(PANEL))
  it('models the running action per row, not as a global flag', () => {
    expect(src).toMatch(/rowBusy, setRowBusy\] = useState<Record<string, RowAction>>/)
    expect(src).toContain('busy={rowBusy[c.certificateId]}')
  })
  it('scopes disabling to the row that is working', () => {
    expect(src).toContain('disabled={!!busy}')
  })
  it('Download is guarded and shows its own spinner', () => {
    expect(src).toContain('if (rowBusy[id]) return')
    expect(src).toContain("busy === 'download' ? spin")
    expect(src).toMatch(/finally \{ markRows\(\[id\], null\) \}/)
  })
  it('marks every affected row during a BULK regenerate or delete, and restores it afterwards', () => {
    expect(src).toMatch(/markRows\(ids, 'regenerate'\)/)
    expect(src).toMatch(/markRows\(ids, 'delete'\)/)
    expect(src).toMatch(/markRows\(ids, null\)/)
  })
  it('uses no artificial delay and no fabricated progress', () => {
    expect(src).not.toMatch(/setTimeout\(\s*\(\)\s*=>\s*set(Notice|RowBusy)/)
  })
})
