// RD-STORAGE-04 Phase 2B.1.1 — the reconciliation CLI's safety preflight (pure; injected file reader).
// No real env file is read and no command is run: every case is an in-memory file + shell snapshot.

import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  DEFAULT_EMULATOR_PROJECT, formatPreflightBanner, isLoopbackHost, parseEnvFile, runPreflight,
  type PreflightOk, type PreflightResult,
} from '@/features/media-studio/reconciliation/cliPreflight'

/** An emulator env file shaped like .env.emulator (R2 credentials EMPTY, demo project). */
const EMULATOR_FILE = [
  'NEXT_PUBLIC_FIREBASE_EMULATOR=true',
  'NEXT_PUBLIC_FIREBASE_PROJECT_ID=demo-rdinv-local',
  'GCLOUD_PROJECT=demo-rdinv-local',
  'FIRESTORE_EMULATOR_HOST=127.0.0.1:8080',
  'FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9099',
  'FIREBASE_STORAGE_EMULATOR_HOST=127.0.0.1:9199',
  'FIREBASE_SERVICE_ACCOUNT_KEY=emulator-placeholder',
  'R2_ACCOUNT_ID=', 'R2_BUCKET=', 'R2_ACCESS_KEY_ID=', 'R2_SECRET_ACCESS_KEY=', 'R2_PUBLIC_URL=',
  'TICKET_SECRET=x',
].join('\r\n')                                         // CRLF, like a Windows checkout

/** A production-shaped env file (like .env.local): real project, service account, R2 credentials. */
const PRODUCTION_FILE = [
  'NEXT_PUBLIC_FIREBASE_PROJECT_ID=registerdesk-c91a3',
  'FIREBASE_SERVICE_ACCOUNT_KEY=eyJ0eXBlIjoic2VydmljZV9hY2NvdW50In0=',
  'R2_ACCOUNT_ID=acct', 'R2_BUCKET=registerdesk-assets', 'R2_ACCESS_KEY_ID=AKIA', 'R2_SECRET_ACCESS_KEY=s3cr3t',
].join('\n')

function run(opts: { argv?: string[]; file?: string | null; files?: Record<string, string>; shell?: Record<string, string> } = {}): PreflightResult {
  const files: Record<string, string> = opts.files ?? { '.env.emulator': opts.file === undefined ? EMULATOR_FILE : (opts.file ?? '') }
  if (opts.file === null) delete files['.env.emulator']
  return runPreflight({
    argv: opts.argv ?? ['--read-only', '--env-file', '.env.emulator'],
    shellEnv: opts.shell ?? {},
    readFile: p => (p in files ? files[p] : null),
  })
}
const err = (r: PreflightResult) => (r.ok ? '' : r.error)

describe('2B.1.1 · mandatory flags and env file', () => {
  it('--read-only is mandatory', () => {
    const r = run({ argv: ['--env-file', '.env.emulator'] })
    expect(r).toMatchObject({ ok: false, exitCode: 2 })
    expect(err(r)).toMatch(/--read-only/)
  })

  it('--env-file is mandatory — there is NO .env.local default', () => {
    for (const argv of [['--read-only'], ['--read-only', '--env-file'], ['--read-only', '--env-file', '--event']]) {
      const r = run({ argv, files: { '.env.local': PRODUCTION_FILE } })
      expect(r.ok, argv.join(' ')).toBe(false)
      expect(err(r)).toMatch(/--env-file <path> is REQUIRED/)
    }
  })

  it('a missing or unreadable env file is refused', () => {
    const r = run({ argv: ['--read-only', '--env-file', '.env.nope'] })
    expect(r.ok).toBe(false)
    expect(err(r)).toMatch(/does not exist or cannot be read/)
  })
})

describe('2B.1.1 · emulator-only', () => {
  it('correct emulator configuration is accepted; Cloudflare R2 is never configured', () => {
    const r = run()
    expect(r.ok).toBe(true)
    const ok = r as PreflightOk
    expect(ok.firestore).toEqual({ emulatorHost: '127.0.0.1:8080', hostSource: 'env file', adminProjectId: DEFAULT_EMULATOR_PROJECT })
    expect(ok.apply.FIRESTORE_EMULATOR_HOST).toBe('127.0.0.1:8080')
    expect(ok.apply.R2_ACCESS_KEY_ID).toBe('')
    expect(ok.privateInspection).toEqual({ status: 'skipped', reason: 'R2 not configured' })
    expect(ok.publicInspection).toEqual({ status: 'skipped', reason: 'public storage not configured' })
  })

  it('missing emulator host is refused', () => {
    const r = run({ file: EMULATOR_FILE.replace('FIRESTORE_EMULATOR_HOST=127.0.0.1:8080', 'FIRESTORE_EMULATOR_HOST=') })
    expect(err(r)).toMatch(/FIRESTORE_EMULATOR_HOST is not set/)
    const remote = run({ file: EMULATOR_FILE.replace('127.0.0.1:8080', 'firestore.googleapis.com:443') })
    expect(err(remote)).toMatch(/loopback/)
  })

  it('a wrong Firebase project is refused (not the expected one, not demo-, or inconsistent ids)', () => {
    expect(err(run({ file: EMULATOR_FILE.replace('GCLOUD_PROJECT=demo-rdinv-local', 'GCLOUD_PROJECT=demo-rdinv-other') }))).toMatch(/not the expected emulator project/)
    expect(err(run({ file: EMULATOR_FILE.replace('GCLOUD_PROJECT=demo-rdinv-local', 'GCLOUD_PROJECT=') }))).toMatch(/GCLOUD_PROJECT is not set/)
    expect(err(run({ file: EMULATOR_FILE.replace('NEXT_PUBLIC_FIREBASE_PROJECT_ID=demo-rdinv-local', 'NEXT_PUBLIC_FIREBASE_PROJECT_ID=registerdesk-c91a3') }))).toMatch(/disagrees with GCLOUD_PROJECT/)
    expect(err(run({ argv: ['--read-only', '--env-file', '.env.emulator', '--expect-project', 'registerdesk-c91a3'] }))).toMatch(/dedicated inventory emulator project/)
    // RD-STORAGE Commit 1 — the shared development emulator project is refused even though it is a demo- project
    expect(err(run({ argv: ['--read-only', '--env-file', '.env.emulator', '--expect-project', 'demo-registerdesk'],
      file: EMULATOR_FILE.replace(/demo-rdinv-local/g, 'demo-registerdesk') }))).toMatch(/dedicated inventory emulator project/)
    // an explicitly expected demo project that matches is fine
    const other = run({ argv: ['--read-only', '--env-file', '.env.emulator', '--expect-project', 'demo-rdinv-recon'],
      file: EMULATOR_FILE.replace(/demo-rdinv-local/g, 'demo-rdinv-recon') })
    expect(other.ok).toBe(true)
  })

  it('a production env file (like .env.local) is rejected', () => {
    const r = run({ argv: ['--read-only', '--env-file', '.env.local'], files: { '.env.local': PRODUCTION_FILE } })
    expect(r.ok).toBe(false)
    expect(err(r)).toMatch(/FIRESTORE_EMULATOR_HOST is not set/)
    // even if someone added an emulator host to it, its real project + R2 keys are refused
    const sneaky = PRODUCTION_FILE + '\nFIRESTORE_EMULATOR_HOST=127.0.0.1:8080\nGCLOUD_PROJECT=registerdesk-c91a3'
    expect(err(run({ argv: ['--read-only', '--env-file', '.env.local'], files: { '.env.local': sneaky } }))).toMatch(/not the expected emulator project/)
    const sneaky2 = sneaky.replace('GCLOUD_PROJECT=registerdesk-c91a3', 'GCLOUD_PROJECT=demo-rdinv-local').replace('NEXT_PUBLIC_FIREBASE_PROJECT_ID=registerdesk-c91a3', 'NEXT_PUBLIC_FIREBASE_PROJECT_ID=demo-rdinv-local')
    expect(err(run({ argv: ['--read-only', '--env-file', '.env.local'], files: { '.env.local': sneaky2 } }))).toMatch(/R2 credentials are configured/)
    expect(err(run({ file: EMULATOR_FILE + '\nVERCEL_ENV=production' }))).toMatch(/VERCEL_ENV is "production"/)
    expect(err(run({ file: EMULATOR_FILE + '\nGOOGLE_APPLICATION_CREDENTIALS=/k.json' }))).toMatch(/GOOGLE_APPLICATION_CREDENTIALS/)
  })

  it('R2 credentials or a public bucket are refused; EMPTY R2 → private inspection skipped (R2 not configured)', () => {
    expect(err(run({ file: EMULATOR_FILE.replace('R2_ACCESS_KEY_ID=', 'R2_ACCESS_KEY_ID=AKIA') }))).toMatch(/R2 credentials are configured \(R2_ACCESS_KEY_ID\)/)
    expect(err(run({ file: EMULATOR_FILE + '\nR2_PUBLIC_BUCKET=registerdesk-public' }))).toMatch(/R2_PUBLIC_BUCKET is configured/)
    const ok = run() as PreflightOk
    expect(ok.privateInspection.reason).toBe('R2 not configured')
  })
})

describe('2B.1.1 · the shell cannot silently redirect', () => {
  it('a shell value that differs from the env file is refused (project, credentials, R2, VERCEL_ENV)', () => {
    for (const [k, v] of Object.entries({
      GCLOUD_PROJECT: 'registerdesk-c91a3', FIREBASE_SERVICE_ACCOUNT_KEY: 'real', GOOGLE_APPLICATION_CREDENTIALS: '/k.json',
      R2_ACCESS_KEY_ID: 'AKIA', R2_BUCKET: 'registerdesk-assets', VERCEL_ENV: 'production', NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'registerdesk-c91a3',
    })) {
      const r = run({ shell: { [k]: v } })
      expect(r.ok, k).toBe(false)
      expect(err(r), k).toMatch(new RegExp(`shell variable ${k} differs`))
    }
  })

  it('the shell may only move the emulator to ANOTHER LOOPBACK port (reported as "from shell")', () => {
    const r = run({ shell: { FIRESTORE_EMULATOR_HOST: '127.0.0.1:18085' } }) as PreflightOk
    expect(r.ok).toBe(true)
    expect(r.firestore).toMatchObject({ emulatorHost: '127.0.0.1:18085', hostSource: 'shell' })
    expect(r.apply.FIRESTORE_EMULATOR_HOST).toBe('127.0.0.1:18085')
    expect(err(run({ shell: { FIRESTORE_EMULATOR_HOST: 'firestore.googleapis.com:443' } }))).toMatch(/not a loopback emulator host/)
  })

  it('the env file is applied OVER the shell (an identical shell value is fine)', () => {
    const r = run({ shell: { GCLOUD_PROJECT: 'demo-rdinv-local', UNRELATED: 'x' } }) as PreflightOk
    expect(r.ok).toBe(true)
    expect(r.apply.GCLOUD_PROJECT).toBe('demo-rdinv-local')
  })
})

describe('2B.1.1 · banner', () => {
  it('names the emulator, the ACTUAL Firebase Admin project, and both skipped inspections with reasons', () => {
    const b = formatPreflightBanner(run({ shell: { FIRESTORE_EMULATOR_HOST: 'localhost:18085' } }) as PreflightOk)
    expect(b).toContain('READ-ONLY · EMULATOR-ONLY')
    expect(b).toContain('env file: .env.emulator · deployment: development')
    expect(b).toContain('Firestore: EMULATOR at localhost:18085 (host from shell) · Firebase Admin project: demo-rdinv-local')
    expect(b).toContain('private inspection: skipped (R2 not configured)')
    expect(b).toContain('public inspection: skipped (public storage not configured)')
    expect(b).not.toMatch(/emulator-placeholder|s3cr3t|AKIA/)
  })
})

describe('2B.1.1 · helpers and the script wiring (source contract)', () => {
  it('parses CRLF env files and recognises only loopback hosts', () => {
    expect(parseEnvFile('A=1\r\nB="two"\r\n# c\r\nexport C=3')).toEqual({ A: '1', B: 'two', C: '3' })
    for (const h of ['127.0.0.1:8080', 'localhost:1', '[::1]:9000']) expect(isLoopbackHost(h), h).toBe(true)
    for (const h of ['10.0.0.1:8080', 'example.com:8080', '127.0.0.1', '127.0.0.1:0', '127.0.0.1:70000', '']) expect(isLoopbackHost(h), h).toBe(false)
  })

  it('the script runs the preflight BEFORE loading anything that reads the environment, and has no .env.local default', () => {
    const s = readFileSync(join(process.cwd(), 'scripts/reconcile-public-media.ts'), 'utf8')
    const code = s.replace(/^\s*(\/\/|\*|\/\*\*).*$/gm, '')
    expect(code).not.toContain("'.env.local'")
    expect(code).toContain("from '../features/media-studio/reconciliation/cliPreflight'")
    const pre = code.indexOf('runPreflight(')
    const firstDynamic = code.indexOf("await import('@/")
    expect(pre).toBeGreaterThan(-1)
    expect(firstDynamic).toBeGreaterThan(pre)
    expect(code.indexOf('process.exit(preflight.exitCode)')).toBeLessThan(firstDynamic)
    // static imports are only node built-ins and the pure preflight
    const statics = code.match(/^import .*$/gm) ?? []
    expect(statics.every(l => /node:fs|node:path|cliPreflight/.test(l))).toBe(true)
    // defence in depth after load
    expect(code).toContain('env.privateInspectable || env.publicInspectable')
  })
})
