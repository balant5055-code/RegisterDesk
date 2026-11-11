// Financial remediation · Phase 0 — READ-ONLY sizing reports (CLI). Logic: lib/reports/financialPhase0.ts.
//
//   npx dotenv -e .env.emulator -- npx tsx scripts/report-financial-phase0.ts <report> [options]
//
//   <report>   capacity-addon-orders | orphaned-certificate-units | legacy-wallet-balances | retired-media-credits | activation-orders | oversold-events | all
//   --json                  machine-readable output (default: summary + table)
//   --older-than-hours N    capacity-addon-orders only (default 24)
//   --prefix ID             only document ids starting with ID
//   --page-size N           documents per page (default 200, max 500)
//   --max N                 stop after N documents per scan (default 20000; truncation is reported)
//
// SAFETY
// • WRITES NOTHING, calls no payment gateway, repairs nothing.
// • PHASE 0 TARGET = THE FIREBASE EMULATOR ONLY. The guard below runs BEFORE the Admin SDK is loaded
//   and refuses unless FIRESTORE_EMULATOR_HOST is set and the project is a `demo-` project. Running
//   these reports against production is NOT enabled here: it needs owner decision D-20 and a separate,
//   reviewed change.

import { phase0TargetProblem, PHASE0_REPORTS, type Phase0ReportName } from '@/lib/reports/financialPhase0'

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name)
  return i > -1 ? process.argv[i + 1] : undefined
}
function num(name: string): number | undefined {
  const v = arg(name)
  if (v === undefined) return undefined
  const n = Number(v)
  if (!Number.isFinite(n) || n < 0) { console.error(`${name} must be a non-negative number`); process.exit(2) }
  return n
}

async function main() {
  const problem = phase0TargetProblem(process.env)
  if (problem) {
    console.error(`REFUSED: ${problem}`)
    process.exit(3)
  }
  const which = process.argv[2]
  const names = Object.keys(PHASE0_REPORTS) as Phase0ReportName[]
  const selected: Phase0ReportName[] = which === 'all' ? names : names.includes(which as Phase0ReportName) ? [which as Phase0ReportName] : []
  if (selected.length === 0) {
    console.error(`Usage: report-financial-phase0.ts <${names.join(' | ')} | all> [--json] [--older-than-hours N] [--prefix ID] [--page-size N] [--max N]`)
    process.exit(2)
  }
  const { adminDb } = await import('@/lib/firebase/admin')       // loaded only after the guard passed
  const options = { docIdPrefix: arg('--prefix'), pageSize: num('--page-size'), maxDocs: num('--max'), olderThanHours: num('--older-than-hours') }
  const results = []
  for (const name of selected) results.push(await PHASE0_REPORTS[name](adminDb, options))
  if (process.argv.includes('--json')) { console.log(JSON.stringify(results, null, 2)); return }
  for (const r of results) {
    console.log(`\n${r.report} — READ-ONLY (nothing was written) · scanned ${r.scanned}${r.truncated ? ' · TRUNCATED' : ''}`)
    console.log(r.totals)
    if (r.rows.length) console.table(r.rows.slice(0, 50))
    if (r.rows.length > 50) console.log(`… ${r.rows.length - 50} more (use --json)`)
    for (const l of r.limitations) console.log(`  note: ${l}`)
  }
}

main().then(() => process.exit(0)).catch(err => { console.error(err); process.exit(1) })
