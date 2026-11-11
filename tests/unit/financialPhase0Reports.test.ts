// Financial remediation · Phase 0 — the sizing reports are READ-ONLY and EMULATOR-ONLY.
// Behaviour against seeded data: tests/emulator/financialPhase0Reports.emu.test.ts.

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { phase0TargetProblem, toMs } from '@/lib/reports/financialPhase0'

const code = (rel: string) => readFileSync(path.resolve(__dirname, '../..', rel), 'utf8').replace(/\r\n/g, '\n')
const stripComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')

describe('read-only by construction', () => {
  const lib = stripComments(code('lib/reports/financialPhase0.ts'))
  it('the report module has no write, delete, transaction or batch call', () => {
    expect(lib).not.toMatch(/\.(set|update|delete|create|add)\(/)
    expect(lib).not.toMatch(/runTransaction|\.batch\(|bulkWriter|recursiveDelete|FieldValue/)
  })
  it('its ONLY import is the Firestore types — no payment gateway, admin singleton or money-moving module', () => {
    // (Stored field names such as `razorpayOrderId` are read as data; only imports could reach a gateway.)
    const imports = lib.split('\n').filter(l => /^\s*import\b/.test(l))
    expect(imports).toEqual([`import { FieldPath, type Firestore, type Query, type QueryDocumentSnapshot } from 'firebase-admin/firestore'`])
    expect(lib).not.toMatch(/\bimport\s*\(/)          // no dynamic imports either
  })
  it('every scan is bounded (page size and a document cap)', () => {
    expect(lib).toContain('Math.min(o.pageSize ?? DEFAULT_PAGE, 500)')
    expect(lib).toContain('if (scanned >= o.maxDocs) return { scanned, truncated: true }')
  })
})

describe('emulator-only target (Phase 0)', () => {
  it('refuses without an emulator host or with a real project id', () => {
    expect(phase0TargetProblem({})).toMatch(/FIRESTORE_EMULATOR_HOST is not set/)
    expect(phase0TargetProblem({ FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080', GCLOUD_PROJECT: 'registerdesk-c91a3' })).toMatch(/not a demo- project/)
    expect(phase0TargetProblem({ FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080' })).toMatch(/not a demo- project/)
  })
  it('accepts only the emulator with a demo- project', () => {
    expect(phase0TargetProblem({ FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080', GCLOUD_PROJECT: 'demo-registerdesk' })).toBeNull()
  })
  it('the CLI runs the guard BEFORE the Admin SDK is loaded, and has no other way in', () => {
    const cli = stripComments(code('scripts/report-financial-phase0.ts'))
    const guard = cli.indexOf('phase0TargetProblem(process.env)')
    const load = cli.indexOf("await import('@/lib/firebase/admin')")
    expect(guard).toBeGreaterThan(-1)
    expect(load).toBeGreaterThan(guard)
    expect(cli).not.toMatch(/^import .*firebase\/admin/m)
    expect(cli).not.toMatch(/razorpay|--allow-production|--production/i)
  })
})

describe('timestamps', () => {
  it('reads Firestore timestamps, dates, numbers and ISO strings; anything else is unknown', () => {
    expect(toMs({ toMillis: () => 42 })).toBe(42)
    expect(toMs(new Date(5))).toBe(5)
    expect(toMs(7)).toBe(7)
    expect(toMs('1970-01-01T00:00:01.000Z')).toBe(1000)
    expect(toMs('not a date')).toBeNull()
    expect(toMs(null)).toBeNull()
  })
})
