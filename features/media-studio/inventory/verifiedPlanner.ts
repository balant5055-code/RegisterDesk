// P2.3 A3.1 — the ONLY planner entry point for commands and production-capable code.
//
// The backfill planner (reconciliation/backfillPlanner.ts) is pure and must keep its narrow runtime-import
// rule, so authentication lives here: the stored merged report is HMAC-verified (integrity.ts) — artefact
// type 'merged-report', exact signed form, the integrity key of THIS operation — BEFORE any report data is
// validated or planned. Unsigned reports (including Phase 2B single reports), wrong keys, modified content
// and unsupported integrity versions are refused. The pure planner is reached only from here
// (`planBackfillFromUnverifiedReport`; enforced by inventoryIntegrityBoundary.test.ts).

import { planBackfillFromUnverifiedReport, validateReconcileReport, type BackfillPlan } from '@/features/media-studio/reconciliation/backfillPlanner'
import { readSignedArtifactText } from './integrity'
import { isDatasetProvenance } from './provenanceRules'

export type VerifiedPlanResult = { ok: true; plan: BackfillPlan } | { ok: false; error: string }

export function planBackfillFromSignedMergedReport(text: string, integrityKey: Uint8Array, opts: { planId?: string; now?: () => number } = {}): VerifiedPlanResult {
  const auth = readSignedArtifactText('merged-report', text, integrityKey)
  if (!auth.ok) return { ok: false, error: auth.error === 'not valid JSON' ? 'the input could not be read as JSON' : `the merged report failed its integrity check — ${auth.error}` }
  const v = validateReconcileReport(auth.payload)
  if (!v.ok) return { ok: false, error: v.error }
  // RD-STORAGE Commit 1 — the plan must name the dataset it was built from.
  if (!isDatasetProvenance((v.report.environment as Record<string, unknown>).datasetProvenance)) {
    return { ok: false, error: 'the merged report does not identify its source dataset (no dataset provenance) — merge segment reports from the current inventory-emulator' }
  }
  return { ok: true, plan: planBackfillFromUnverifiedReport(v.report, opts) }
}
