// RD-NOTIFY-ADMIN-01 — the two organizer submissions that could email the admin twice from one action: a support ticket
// reply and a new feature request. Each form now sends ONE Idempotency-Key per attempt (reused by a retry of the same
// content, renewed after success or when the content changes) and has a synchronous in-flight guard, because the
// `sending` state only disables the button on the next render. The server side (deterministic ids, replay answered,
// nothing written twice — sequential and concurrent) is proven in tests/emulator/notificationDedup.emu.test.ts.

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const read = (p: string) => readFileSync(resolve(process.cwd(), p), 'utf8')
const between = (src: string, start: string, end: string) => {
  const a = src.indexOf(start); const b = src.indexOf(end, a)
  if (a < 0 || b < 0) throw new Error(`section not found: ${start}`)
  return src.slice(a, b)
}

describe.each([
  { name: 'support ticket reply', file: 'app/(dashboard)/dashboard/support/SupportCenterClient.tsx', start: 'function Composer(', end: '// ─── New ticket', url: '/replies`' },
  { name: 'new feature request', file: 'app/(dashboard)/dashboard/feature-requests/FeatureRequestsClient.tsx', start: 'function RequestForm(', end: 'const err = (k: string)', url: "'/api/organizer/feature-requests', { method: 'POST'" },
])('$name form', ({ file, start, end, url }) => {
  const src = between(read(file), start, end)

  it('sends one Idempotency-Key per attempt, reused for a retry of the same content', () => {
    expect(src).toContain('const attempt = useRef<{ key: string; sig: string } | null>(null)')
    expect(src).toContain('if (!attempt.current || attempt.current.sig !== sig) attempt.current = { key: crypto.randomUUID(), sig }')
    expect(src).toContain("headers: { 'Idempotency-Key': attempt.current.key }")
    expect(src).toContain(url)
    expect(src).toContain('attempt.current = null')                    // a NEW submission after success gets a new key
  })

  it('has a synchronous in-flight guard, released whatever happens', () => {
    expect(src).toContain('const busy = useRef(false)')
    expect(src).toMatch(/e\.preventDefault\(\)\s*\n\s*if \(busy\.current\) return/)
    expect(src).toContain('busy.current = true')
    expect(src).toMatch(/finally \{ busy\.current = false; setSending\(false\) \}/)
  })
})

describe('the routes accept and validate the key; no key keeps the previous behaviour', () => {
  it.each([
    'app/api/organizer/support/tickets/[id]/replies/route.ts',
    'app/api/organizer/feature-requests/route.ts',
  ])('%s', file => {
    const src = read(file)
    expect(src).toContain("const key = req.headers.get('idempotency-key')")
    expect(src).toContain("if (key !== null && !IDEMPOTENCY_KEY_RE.test(key)) return NextResponse.json({ error: 'Invalid Idempotency-Key.', code: 'INVALID' }, { status: 400 })")
    expect(src).toContain('idempotencyKey: key')
  })

  it('the feature route uses the same key rule as the support routes', () => {
    const rule = /const IDEMPOTENCY_KEY_RE = (\/.+\/)/
    expect(read('app/api/organizer/feature-requests/route.ts').match(rule)?.[1]).toBe(read('lib/support/http.ts').match(/export const IDEMPOTENCY_KEY_RE = (\/.+\/)/)?.[1])
  })
})
