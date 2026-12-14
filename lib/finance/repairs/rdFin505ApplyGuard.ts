// RD-FIN-505 · the run guard of scripts/repair-rd-fin-505.ts. PURE (no Firestore, no I/O): every decision is testable.
//
// DRY RUN is the default and is allowed against any target (it only reads).
// --apply is allowed in exactly two shapes:
//   • EMULATOR   — FIRESTORE_EMULATOR_HOST set and a `demo-` project (unchanged from before; no confirmation needed).
//   • PRODUCTION — no emulator host at all, AND `--confirm-production-repair <repair id>` whose value is EXACTLY this
//                  repair's id (RD-FIN-505-2026-12). Nothing else enables a production write: no other repair id, no
//                  `--flag=value` spelling, no prefix / case / whitespace variant, no other tool.
// Anything ambiguous (an emulator host with a non-demo project, an auth-emulator host without the Firestore one, a
// demo project without an emulator host) refuses --apply.
//
// Phase 2 (verifyRd505CredentialTarget) runs AFTER the Admin SDK is loaded and BEFORE the first read or write: the
// project the SDK will actually talk to must match the target phase 1 decided (production → registerdesk-c91a3).
//
// This guard only decides WHETHER the run may write. What is written, the preconditions, idempotency and the single
// transaction are unchanged in lib/finance/repairs/rdFin505Repair.ts.

import { RD_FIN_505_REPAIR_ID } from './rdFin505RepairPlan'

export const RD_FIN_505_CONFIRM_FLAG = '--confirm-production-repair'
/** The only production project this repair may ever write to. */
export const RD_FIN_505_PRODUCTION_PROJECT = 'registerdesk-c91a3'

export type Rd505Target = 'emulator' | 'production' | 'ambiguous'

export type Rd505Refusal =
  | 'UNKNOWN_ARGUMENT' | 'MISSING_VALUE' | 'DUPLICATE_ARGUMENT'
  | 'CONFIRM_WITHOUT_APPLY'
  | 'AMBIGUOUS_TARGET'
  | 'PRODUCTION_CONFIRMATION_REQUIRED' | 'REPAIR_ID_MISMATCH'
  | 'CONFIRM_ON_EMULATOR'
  | 'CREDENTIAL_TARGET_MISMATCH'

export type Rd505RunDecision =
  | { mode: 'dry-run'; target: Rd505Target }
  | { mode: 'apply'; target: 'emulator' | 'production'; actor: string; reason: string }
  | { mode: 'refused'; code: Rd505Refusal; message: string }

type Env = Readonly<Record<string, string | undefined>>

const VALUE_FLAGS = new Set(['--actor', '--reason', RD_FIN_505_CONFIRM_FLAG])
const BOOL_FLAGS = new Set(['--apply'])

const refuse = (code: Rd505Refusal, message: string): Rd505RunDecision => ({ mode: 'refused', code, message })

export function projectOf(env: Env): string {
  return env.GCLOUD_PROJECT ?? env.NEXT_PUBLIC_FIREBASE_PROJECT_ID ?? ''
}

/** Where the Admin SDK will point, from the environment alone (mirrors lib/firebase/admin.ts). */
export function rd505Target(env: Env): Rd505Target {
  const fsEmu = !!env.FIRESTORE_EMULATOR_HOST
  const authEmu = !!env.FIREBASE_AUTH_EMULATOR_HOST
  const demo = projectOf(env).startsWith('demo-')
  if (fsEmu && demo) return 'emulator'
  if (!fsEmu && !authEmu && !demo) return 'production'
  return 'ambiguous'
}

/** Phase 1 — before anything is imported or read. */
export function decideRd505Run(argv: readonly string[], env: Env): Rd505RunDecision {
  const values = new Map<string, string>()
  const bools = new Set<string>()
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (BOOL_FLAGS.has(a)) {
      if (bools.has(a)) return refuse('DUPLICATE_ARGUMENT', `${a} given twice`)
      bools.add(a)
    } else if (VALUE_FLAGS.has(a)) {
      if (values.has(a)) return refuse('DUPLICATE_ARGUMENT', `${a} given twice`)
      const v = argv[i + 1]
      if (v === undefined || v.startsWith('--')) return refuse('MISSING_VALUE', `${a} needs a value`)
      values.set(a, v)
      i++
    } else {
      return refuse('UNKNOWN_ARGUMENT', `unknown argument: ${a}`)
    }
  }

  const target = rd505Target(env)
  const confirm = values.get(RD_FIN_505_CONFIRM_FLAG)

  if (!bools.has('--apply')) {
    if (confirm !== undefined) return refuse('CONFIRM_WITHOUT_APPLY', `${RD_FIN_505_CONFIRM_FLAG} is only meaningful with --apply`)
    return { mode: 'dry-run', target }
  }

  if (target === 'ambiguous') {
    return refuse('AMBIGUOUS_TARGET', `--apply refused: the environment is neither the emulator (FIRESTORE_EMULATOR_HOST + a demo- project) nor production (no emulator host, no demo- project); project "${projectOf(env) || '(unset)'}"`)
  }
  if (target === 'emulator') {
    if (confirm !== undefined) return refuse('CONFIRM_ON_EMULATOR', `${RD_FIN_505_CONFIRM_FLAG} is for production only`)
  } else {
    if (confirm === undefined) return refuse('PRODUCTION_CONFIRMATION_REQUIRED', `production --apply requires ${RD_FIN_505_CONFIRM_FLAG} ${RD_FIN_505_REPAIR_ID}`)
    if (confirm !== RD_FIN_505_REPAIR_ID) return refuse('REPAIR_ID_MISMATCH', `${RD_FIN_505_CONFIRM_FLAG} must be exactly ${RD_FIN_505_REPAIR_ID}`)
  }
  return { mode: 'apply', target, actor: values.get('--actor') ?? '', reason: values.get('--reason') ?? '' }
}

/**
 * Phase 2 — after the Admin SDK is loaded, before the first read or write: the project the SDK actually talks to
 * (the service-account credential's project in production; the configured demo project on the emulator).
 */
export function verifyRd505CredentialTarget(decision: Rd505RunDecision, sdkProjectId: string | undefined): Rd505RunDecision {
  if (decision.mode !== 'apply') return decision
  const ok = decision.target === 'production'
    ? sdkProjectId === RD_FIN_505_PRODUCTION_PROJECT
    : typeof sdkProjectId === 'string' && sdkProjectId.startsWith('demo-')
  return ok ? decision : refuse('CREDENTIAL_TARGET_MISMATCH', `--apply refused: the Admin SDK targets project "${sdkProjectId ?? '(unknown)'}", expected ${decision.target === 'production' ? RD_FIN_505_PRODUCTION_PROJECT : 'a demo- project'}`)
}
