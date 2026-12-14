// RD-FIN-505 · the production-apply guard (lib/finance/repairs/rdFin505ApplyGuard.ts) and the CLI's refusal paths.
// Pure decisions + the REAL CLI run as a subprocess for refusals only. No production access is possible here: the
// subprocesses get an explicit minimal environment (dummy secrets, an offline throwaway credential), and every case
// run end-to-end must refuse BEFORE Firestore is read (exit 2).

import { describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import {
  decideRd505Run, verifyRd505CredentialTarget, rd505Target,
  RD_FIN_505_CONFIRM_FLAG, RD_FIN_505_PRODUCTION_PROJECT,
} from '@/lib/finance/repairs/rdFin505ApplyGuard'
import { RD_FIN_505_REPAIR_ID } from '@/lib/finance/repairs/rdFin505RepairPlan'

const PROD = { NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'registerdesk-c91a3' }
const EMU = { FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080', GCLOUD_PROJECT: 'demo-registerdesk' }
const ACT = ['--actor', 'super-uid', '--reason', 'approved-historical-repair']
const C = RD_FIN_505_CONFIRM_FLAG
const code = (d: ReturnType<typeof decideRd505Run>) => (d.mode === 'refused' ? d.code : d.mode)

describe('RD-FIN-505 guard · phase 1 (arguments + environment)', () => {
  it('the repair id and flag are the reviewed ones', () => {
    expect(RD_FIN_505_REPAIR_ID).toBe('RD-FIN-505-2026-12')
    expect(C).toBe('--confirm-production-repair')
    expect(RD_FIN_505_PRODUCTION_PROJECT).toBe('registerdesk-c91a3')
  })

  it('dry run is the default on every target', () => {
    for (const env of [PROD, EMU, {}, { FIRESTORE_EMULATOR_HOST: 'x', GCLOUD_PROJECT: 'registerdesk-c91a3' }]) {
      expect(decideRd505Run([], env).mode).toBe('dry-run')
      expect(decideRd505Run(ACT, env).mode).toBe('dry-run')
    }
  })

  it('production --apply WITHOUT the confirmation flag is refused', () => {
    expect(code(decideRd505Run(['--apply', ...ACT], PROD))).toBe('PRODUCTION_CONFIRMATION_REQUIRED')
    expect(code(decideRd505Run(['--apply'], {}))).toBe('PRODUCTION_CONFIRMATION_REQUIRED')
  })

  it('a different repair id — or any variant of this one — is refused', () => {
    for (const id of ['RD-FIN-505-2026-11', 'RD-FIN-506-2026-12', 'rd-fin-505-2026-12', 'RD-FIN-505', 'RD-FIN-505-2026-12 ', ' RD-FIN-505-2026-12', 'RD-FIN-505-2026-12x', 'true', 'yes', '1']) {
      expect(code(decideRd505Run(['--apply', C, id, ...ACT], PROD)), id).toBe('REPAIR_ID_MISMATCH')
    }
    expect(code(decideRd505Run(['--apply', `${C}=${RD_FIN_505_REPAIR_ID}`, ...ACT], PROD))).toBe('UNKNOWN_ARGUMENT')
    expect(code(decideRd505Run(['--apply', C], PROD))).toBe('MISSING_VALUE')
    expect(code(decideRd505Run(['--apply', C, '--actor', 'x'], PROD))).toBe('MISSING_VALUE')
    expect(code(decideRd505Run(['--apply', C, RD_FIN_505_REPAIR_ID, C, RD_FIN_505_REPAIR_ID], PROD))).toBe('DUPLICATE_ARGUMENT')
  })

  it('the exact repair id with --apply is the ONLY production apply', () => {
    expect(decideRd505Run(['--apply', C, RD_FIN_505_REPAIR_ID, ...ACT], PROD))
      .toEqual({ mode: 'apply', target: 'production', actor: 'super-uid', reason: 'approved-historical-repair' })
    expect(code(decideRd505Run([C, RD_FIN_505_REPAIR_ID], PROD))).toBe('CONFIRM_WITHOUT_APPLY')
  })

  it('emulator protections unchanged: demo- + emulator host applies without confirmation; confirmation there is refused', () => {
    expect(decideRd505Run(['--apply', ...ACT], EMU)).toMatchObject({ mode: 'apply', target: 'emulator' })
    expect(code(decideRd505Run(['--apply', C, RD_FIN_505_REPAIR_ID], EMU))).toBe('CONFIRM_ON_EMULATOR')
  })

  it('ambiguous environments refuse --apply (with or without confirmation)', () => {
    const ambiguous = [
      { FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080', GCLOUD_PROJECT: 'registerdesk-c91a3' },   // emulator host, real project
      { FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099', ...PROD },                            // auth emulator only
      { GCLOUD_PROJECT: 'demo-registerdesk' },                                               // demo project, no host
    ]
    for (const env of ambiguous) {
      expect(rd505Target(env)).toBe('ambiguous')
      expect(code(decideRd505Run(['--apply', ...ACT], env))).toBe('AMBIGUOUS_TARGET')
      expect(code(decideRd505Run(['--apply', C, RD_FIN_505_REPAIR_ID, ...ACT], env))).toBe('AMBIGUOUS_TARGET')
    }
  })

  it('unknown or duplicated arguments refuse', () => {
    expect(code(decideRd505Run(['--force'], PROD))).toBe('UNKNOWN_ARGUMENT')
    expect(code(decideRd505Run(['--apply', '--apply'], EMU))).toBe('DUPLICATE_ARGUMENT')
    expect(code(decideRd505Run(['--repair-id', 'RD-FIN-505-2026-12', '--apply'], PROD))).toBe('UNKNOWN_ARGUMENT')
  })
})

describe('RD-FIN-505 guard · phase 2 (the project the Admin SDK actually targets)', () => {
  const prodApply = decideRd505Run(['--apply', C, RD_FIN_505_REPAIR_ID, ...ACT], PROD)
  const emuApply = decideRd505Run(['--apply', ...ACT], EMU)
  it('production apply requires a registerdesk-c91a3 credential', () => {
    expect(verifyRd505CredentialTarget(prodApply, 'registerdesk-c91a3').mode).toBe('apply')
    for (const p of ['registerdesk-staging', 'demo-registerdesk', '', undefined]) {
      expect(code(verifyRd505CredentialTarget(prodApply, p)), String(p)).toBe('CREDENTIAL_TARGET_MISMATCH')
    }
  })
  it('emulator apply requires a demo- project; dry runs pass through untouched', () => {
    expect(verifyRd505CredentialTarget(emuApply, 'demo-x').mode).toBe('apply')
    expect(code(verifyRd505CredentialTarget(emuApply, 'registerdesk-c91a3'))).toBe('CREDENTIAL_TARGET_MISMATCH')
    const dry = decideRd505Run([], PROD)
    expect(verifyRd505CredentialTarget(dry, 'anything')).toBe(dry)
  })
})

describe('RD-FIN-505 guard · scope (no other tool or repair is enabled)', () => {
  const walk = (dir: string): string[] => readdirSync(dir).flatMap(f => {
    const p = join(dir, f)
    if (/node_modules|\.next|\.git/.test(p)) return []
    return statSync(p).isDirectory() ? walk(p) : /\.(m?[jt]sx?)$/.test(f) ? [p.replace(/\\/g, '/')] : []
  })
  it('the guard is imported ONLY by the RD-FIN-505 CLI (and tests)', () => {
    const importers = [...walk('scripts'), ...walk('lib'), ...walk('app')]
      .filter(f => /rdFin505ApplyGuard/.test(readFileSync(f, 'utf8')) && !f.endsWith('lib/finance/repairs/rdFin505ApplyGuard.ts'))
    expect(importers).toEqual(['scripts/repair-rd-fin-505.ts'])
  })
  it('no other repair / migration script mentions the RD-FIN-505 confirmation flag', () => {
    const others = walk('scripts').filter(f => f !== 'scripts/repair-rd-fin-505.ts' && readFileSync(f, 'utf8').includes(C))
    expect(others).toEqual([])
  })
})

// ── the REAL CLI, refusal paths only (each must exit 2 before Firestore is touched) ──
const offlineCredential = (projectId: string) => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } })
  return Buffer.from(JSON.stringify({ type: 'service_account', project_id: projectId, client_email: `guard-test@${projectId}.iam.gserviceaccount.com`, private_key: privateKey })).toString('base64')
}
function cli(args: string[], extra: Record<string, string>) {
  const base: Record<string, string> = {}
  for (const k of ['PATH', 'Path', 'SystemRoot', 'ComSpec', 'APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'HOME', 'TEMP', 'TMP', 'npm_config_cache']) if (process.env[k]) base[k] = process.env[k]!
  const env = { ...base, TICKET_SECRET: 'test-ticket-secret', NEXT_PUBLIC_APP_URL: 'https://test.local', ATTENDEE_SESSION_SECRET: 'test-attendee-session-secret-0123456789-abcdefXYZ', ...extra }
  const r = spawnSync('npx', ['--yes', 'tsx', '--tsconfig', 'tsconfig.json', 'scripts/repair-rd-fin-505.ts', ...args], { env, encoding: 'utf8', shell: process.platform === 'win32', timeout: 120_000 })
  return { status: r.status, out: `${r.stdout}\n${r.stderr}` }
}

describe('RD-FIN-505 CLI · refusals end-to-end (no Firestore access)', () => {
  const T = 180_000
  it('production --apply without the confirmation flag → exit 2, before the Admin SDK loads', () => {
    const r = cli(['--apply', ...ACT], { ...PROD, FIREBASE_SERVICE_ACCOUNT_KEY: 'not-a-credential' })
    expect(r.status, r.out).toBe(2)
    expect(r.out).toContain('REFUSED (PRODUCTION_CONFIRMATION_REQUIRED)')
    expect(r.out).not.toContain('Admin SDK project')
  }, T)
  it('a different repair id → exit 2, before the Admin SDK loads', () => {
    const r = cli(['--apply', C, 'RD-FIN-506-2026-12', ...ACT], { ...PROD, FIREBASE_SERVICE_ACCOUNT_KEY: 'not-a-credential' })
    expect(r.status, r.out).toBe(2)
    expect(r.out).toContain('REFUSED (REPAIR_ID_MISMATCH)')
    expect(r.out).not.toContain('Admin SDK project')
  }, T)
  it('the exact repair id but a credential for ANOTHER project → exit 2 at phase 2, before the first read', () => {
    const r = cli(['--apply', C, RD_FIN_505_REPAIR_ID, ...ACT], { ...PROD, FIREBASE_SERVICE_ACCOUNT_KEY: offlineCredential('registerdesk-staging-x') })
    expect(r.status, r.out).toBe(2)
    expect(r.out).toContain('Admin SDK project: registerdesk-staging-x')
    expect(r.out).toContain('REFUSED (CREDENTIAL_TARGET_MISMATCH)')
    expect(r.out).not.toMatch(/NOT APPLIED|APPLIED \(|DRY RUN/)
  }, T)
  it('an ambiguous environment (emulator host + real project id) refuses --apply → exit 2', () => {
    const r = cli(['--apply', C, RD_FIN_505_REPAIR_ID, ...ACT], { FIRESTORE_EMULATOR_HOST: '127.0.0.1:1', GCLOUD_PROJECT: 'registerdesk-c91a3' })
    expect(r.status, r.out).toBe(2)
    expect(r.out).toContain('REFUSED (AMBIGUOUS_TARGET)')
  }, T)
})
