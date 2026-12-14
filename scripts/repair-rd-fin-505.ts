#!/usr/bin/env node
/* RD-FIN-505 · historical wallet repair for organizer 6WwbkmjkjecWypPJMGJRncm29f22 (noyyal-marathon-2026).
 *
 * DRY RUN (default, read-only — writes nothing; any target):
 *   npx dotenv -e <env file> -- npx tsx --tsconfig tsconfig.json scripts/repair-rd-fin-505.ts
 *
 * APPLY — guarded by lib/finance/repairs/rdFin505ApplyGuard.ts (pure, unit-tested):
 *   EMULATOR   (FIRESTORE_EMULATOR_HOST + a demo- project):
 *     ... scripts/repair-rd-fin-505.ts --apply --actor <uid> --reason "<why>"
 *   PRODUCTION (no emulator host; the Admin credential must target registerdesk-c91a3) — needs separate written
 *   approval AND the exact repair id:
 *     ... scripts/repair-rd-fin-505.ts --apply --confirm-production-repair RD-FIN-505-2026-12 --actor <uid> --reason "<why>"
 *   Anything else refuses (exit 2) BEFORE Firestore is loaded; a credential that targets another project refuses
 *   (exit 2) before the first read. Unknown arguments refuse.
 *
 * The script loads NO env file itself: the caller chooses the environment explicitly (dotenv -e …).
 * Plan + every baseline check: lib/finance/repairs/rdFin505RepairPlan.ts. Writes (one transaction, create-only
 * clawbacks + marker): lib/finance/repairs/rdFin505Repair.ts. Both unchanged by the guard.
 */

import { decideRd505Run, verifyRd505CredentialTarget, projectOf } from '@/lib/finance/repairs/rdFin505ApplyGuard'

async function main() {
  const env = process.env
  // Phase 1 — before anything touches Firestore.
  const decision = decideRd505Run(process.argv.slice(2), env)
  const where = env.FIRESTORE_EMULATOR_HOST ? `EMULATOR ${env.FIRESTORE_EMULATOR_HOST}` : 'PRODUCTION (live Firestore)'
  console.log(`Target: ${where} · project ${projectOf(env) || '(unset)'} · mode ${decision.mode}`)
  if (decision.mode === 'refused') {
    console.error(`REFUSED (${decision.code}): ${decision.message}`)
    process.exit(2)
  }

  // Phase 2 — the project the Admin SDK will actually talk to, checked before the first read or write.
  const { adminApp } = await import('@/lib/firebase/admin')
  const sdkProject = (adminApp.options.credential as { projectId?: string } | undefined)?.projectId ?? adminApp.options.projectId
  const checked = verifyRd505CredentialTarget(decision, sdkProject)
  console.log(`Admin SDK project: ${sdkProject ?? '(unknown)'}`)
  if (checked.mode === 'refused') {
    console.error(`REFUSED (${checked.code}): ${checked.message}`)
    process.exit(2)
  }

  const { dryRunRd505Repair, applyRd505Repair } = await import('@/lib/finance/repairs/rdFin505Repair')
  const { formatRd505Plan } = await import('@/lib/finance/repairs/rdFin505RepairPlan')

  if (checked.mode === 'dry-run') {
    const r = await dryRunRd505Repair()
    console.log(formatRd505Plan(r))
    process.exit(r.ok ? 0 : 1)
  }

  // ONE code path for both targets: the same atomic, precondition-checked, idempotent apply.
  const res = await applyRd505Repair(checked.actor, checked.reason)
  if (!res.applied) { console.error('NOT APPLIED (nothing was written):\n' + res.errors.map(e => `  ✗ ${e}`).join('\n')); process.exit(1) }
  console.log(formatRd505Plan({ ok: true, plan: res.plan }).replace('DRY RUN', `APPLIED (${checked.target})`).replace('(read-only; NOTHING was written)', ''))
}

main().catch(err => { console.error('FATAL:', err instanceof Error ? err.message : err); process.exit(1) })
