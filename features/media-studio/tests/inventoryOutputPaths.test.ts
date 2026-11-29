// RD-STORAGE Commit 1 — safe output paths for every inventory / reconciliation output.
//
// Before: the dataset output and the key list used the policy, but `reconcile --json`, the backfill plan and the merged
// report wrote anywhere (a typo could overwrite .env.local or drop a report inside the repository), and the emulator
// --out-dir check did not resolve links. These pin the shared rules: exclusive creation, no repository / worktree
// location (also through symlinks and Windows junctions), no .env / credential names, and no replacement on publish.

import { afterAll, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  checkOutputDir, checkOutputPath, judgeRealDirectory, publishExclusive, writeFileExclusive,
} from '@/features/media-studio/inventory/outputPathPolicy'

const repoRoot = process.cwd()
const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'rd-c1-out-')))
afterAll(() => { fs.rmSync(tmp, { recursive: true, force: true }) })
const linkType = process.platform === 'win32' ? 'junction' : 'dir'
const read = (p: string) => fs.readFileSync(path.join(process.cwd(), p), 'utf8')

describe('output files', () => {
  it('a fresh .json outside the repository is accepted; .md only where the caller allows it', () => {
    expect(checkOutputPath(path.join(tmp, 'report.json'), { repoRoot }).ok).toBe(true)
    expect(checkOutputPath(path.join(tmp, 'plan.md'), { repoRoot }).ok).toBe(false)
    expect(checkOutputPath(path.join(tmp, 'plan.md'), { repoRoot, extensions: ['.md'] }).ok).toBe(true)
    expect(checkOutputPath(path.join(tmp, 'plan.ts'), { repoRoot, extensions: ['.ts'] }).ok).toBe(false)   // code never
  })

  it('refuses .env / credential / config names and an existing file', () => {
    for (const name of ['.env.local', '.env.json', 'credentials.json', 'secret.json', 'service-account-token.json', 'package.json', 'tsconfig.json']) {
      expect(checkOutputPath(path.join(tmp, name), { repoRoot }).ok, name).toBe(false)
    }
    const existing = path.join(tmp, 'existing.json'); fs.writeFileSync(existing, '{}')
    expect(checkOutputPath(existing, { repoRoot })).toMatchObject({ ok: false, error: expect.stringMatching(/already exists/) })
  })

  it('refuses the repository itself and a path that reaches it through a junction / symlink', () => {
    expect(checkOutputPath(path.join(repoRoot, 'docs', 'report.json'), { repoRoot }).ok).toBe(false)
    const link = path.join(tmp, 'into-repo')
    fs.symlinkSync(path.join(repoRoot, 'docs'), link, linkType)
    const r = checkOutputPath(path.join(link, 'report.json'), { repoRoot })
    expect(r).toMatchObject({ ok: false, error: expect.stringMatching(/repository|source tree/) })
  })
})

describe('output directories', () => {
  it('a new directory under a safe parent is accepted and resolved to its real location', () => {
    const r = checkOutputDir(path.join(tmp, 'scan-out'), { repoRoot })
    expect(r).toMatchObject({ ok: true, path: path.join(tmp, 'scan-out') })
  })

  it('refuses the repository, a junction into it, a credential folder and a missing parent', () => {
    expect(checkOutputDir(path.join(repoRoot, 'tmp-out'), { repoRoot }).ok).toBe(false)
    const link = path.join(tmp, 'repo-junction')
    fs.symlinkSync(repoRoot, link, linkType)
    expect(checkOutputDir(link, { repoRoot }).ok).toBe(false)
    expect(checkOutputDir(path.join(link, 'nested'), { repoRoot }).ok).toBe(false)
    fs.mkdirSync(path.join(tmp, '.ssh'), { recursive: true })
    expect(checkOutputDir(path.join(tmp, '.ssh', 'out'), { repoRoot }).ok).toBe(false)
    expect(checkOutputDir(path.join(tmp, 'no', 'such', 'parent'), { repoRoot }).ok).toBe(false)
    expect(judgeRealDirectory(tmp, repoRoot)).toBeNull()
  })
})

describe('exclusive writes', () => {
  it('writeFileExclusive never overwrites', () => {
    const f = path.join(tmp, 'once.json')
    writeFileExclusive(f, '1')
    expect(() => writeFileExclusive(f, '2')).toThrow(/EEXIST/)
    expect(fs.readFileSync(f, 'utf8')).toBe('1')
  })

  it('publishExclusive never replaces an existing file and always removes the temporary file', () => {
    const final = path.join(tmp, 'merged.json'); fs.writeFileSync(final, 'original')
    const t = path.join(tmp, 'merged.json.tmp-1'); fs.writeFileSync(t, 'new')
    expect(() => publishExclusive(t, final)).toThrow(/EEXIST/)
    expect(fs.readFileSync(final, 'utf8')).toBe('original')
    expect(fs.existsSync(t)).toBe(false)
    const fresh = path.join(tmp, 'fresh.json'); const t2 = path.join(tmp, 'fresh.json.tmp-2'); fs.writeFileSync(t2, 'ok')
    publishExclusive(t2, fresh)
    expect(fs.readFileSync(fresh, 'utf8')).toBe('ok')
    expect(fs.existsSync(t2)).toBe(false)
  })
})

describe('every output site uses the policy', () => {
  it('reconcile --json is judged BEFORE the scan and written exclusively', () => {
    const s = read('scripts/reconcile-public-media.ts')
    expect(s.indexOf('checkOutputPath(jsonArg')).toBeGreaterThan(0)
    expect(s.indexOf('checkOutputPath(jsonArg')).toBeLessThan(s.indexOf('reconcilePublicMedia(reader'))
    expect(s).toContain('writeFileExclusive(jsonOut.path, json)')
    expect(s).not.toMatch(/fs\.writeFileSync\(/)
  })
  it('the backfill plan (.json + .md) is judged before the key is requested and written exclusively', () => {
    const s = read('scripts/plan-public-backfill.ts')
    expect(s.indexOf('checkOutputPath(outJson')).toBeLessThan(s.indexOf('receiveIntegrityKey()'))
    expect(s).toContain("checkOutputPath(outMd, { repoRoot, extensions: ['.md'] })")
    expect(s).not.toMatch(/fs\.writeFileSync\(/)
  })
  it('the merged report is judged and published without replacement', () => {
    const s = read('scripts/merge-reconcile-reports.ts')
    expect(s).toContain('checkOutputPath(output!')
    expect(s).toContain('publishExclusive(tmp, output!)')
    expect(s).not.toContain('fs.renameSync(tmp, output')
  })
  it('the emulator scan --out-dir and resume checkpoint are judged by their real location', () => {
    const s = read('scripts/inventory-emulator.ts')
    expect(s).toContain("checkOutputDir(args['--out-dir'], { repoRoot })")
    expect(s).toContain('checkOutputDir(path.dirname(cpPath), { repoRoot })')
  })
})
