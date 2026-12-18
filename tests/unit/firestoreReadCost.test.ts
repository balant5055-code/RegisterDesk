// RD-READS-01 — fast guards for the 2026-12-17 read spike (~3.9M Firestore reads in 2h from one open admin tab).
// The behaviour itself is proved elsewhere: e2e/platformMonitorRefetch.spec.ts counts real requests in a browser,
// and tests/emulator/operationsHealthWindow.emu.test.ts counts documents read.

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'

const read = (f: string) => readFileSync(f, 'utf8').replace(/\r\n/g, '\n')

describe('RD-READS-01 · Platform Monitor Infrastructure tab', () => {
  const src = read('app/(admin)/admin/platform-monitor/PageClient.tsx')

  it('passes a callback whose identity never changes', () => {
    expect(src).toMatch(/const upgradeInfra = useCallback\([^\n]*, \[\]\)\n/)
    expect(src).toContain('<InfrastructureWorkspace onInfraHealth={upgradeInfra} />')
  })

  it('gives no workspace tab an inline function as a prop', () => {
    expect(src).not.toMatch(/<\w+Workspace[^>]*=\{\s*(\([^)]*\)|\w+)\s*=>/)
  })
})

describe('RD-READS-01 · reconciliationReports window', () => {
  it('bounds the read by date in the query, ordered on the same field (no composite index needed)', () => {
    const line = read('lib/operations/healthMetrics.ts').split('\n').filter(l => l.includes("col('reconciliationReports')"))
    expect(line).toHaveLength(1)
    expect(line[0]).toContain(".where('createdAt', '>=', Timestamp.fromMillis(cutoff)).orderBy('createdAt', 'desc').limit(1000)")
  })
})
