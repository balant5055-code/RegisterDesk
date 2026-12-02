#!/usr/bin/env node
/**
 * scripts/migrate-team-members-v2.ts
 *
 * Team Registration 2.0 · Phase 3 — migrates ONE event's existing team bookings into `registrationMembers`.
 * All logic lives in lib/registrations/teamMembersMigration.ts (tested); this file only parses arguments,
 * guards the target, and prints the report.
 *
 * ═══ SAFETY ══════════════════════════════════════════════════════════════════
 *   • DRY RUN BY DEFAULT. Nothing is written unless --execute is passed.
 *   • ONE EVENT. --event=<eventSlug> is required; there is no "all events" mode.
 *   • EXPLICIT TARGET (RD-FIN-02 pattern). --target=emulator requires FIRESTORE_EMULATOR_HOST and a demo-
 *     project; --target=production requires NO emulator variable and --confirm-project=<project_id> matching
 *     the service account. Run per event, BEFORE its event day, never during live check-in.
 *   • ROLLBACK needs --rollback=<runId> AND --confirm=<eventSlug> repeating the event exactly.
 *   • Does not touch payment, refund, capacity, pricing, counters, check-in history or the `team` snapshot;
 *     does not enable the teamMembersV2 flag (members stay inert until it is on).
 *
 * ═══ USAGE ═══════════════════════════════════════════════════════════════════
 *   npx dotenv -e .env.emulator -- npx tsx scripts/migrate-team-members-v2.ts --target=emulator --event=<slug>             # dry run
 *   npx dotenv -e .env.emulator -- npx tsx scripts/migrate-team-members-v2.ts --target=emulator --event=<slug> --execute
 *   npx dotenv -e .env.emulator -- npx tsx scripts/migrate-team-members-v2.ts --target=emulator --event=<slug> --validate
 *   npx dotenv -e .env.emulator -- npx tsx scripts/migrate-team-members-v2.ts --target=emulator --event=<slug> --rollback=<runId> --confirm=<slug>
 *   Production: the same with --target=production --confirm-project=<project_id> (no emulator variables).
 *   Options: --report=<file.json> (also write the report) · --actor=<name> (recorded on the run)
 */

import fs   from 'node:fs'
import path from 'node:path'

const args = process.argv.slice(2)
const arg  = (k: string) => args.find(a => a.startsWith(`--${k}=`))?.slice(k.length + 3)
const has  = (k: string) => args.includes(`--${k}`)
const fail = (m: string): never => { console.error(m); process.exit(1) }

const TARGET  = arg('target')
const CONFIRM_PROJECT = arg('confirm-project')
const EVENT   = arg('event')
const EXECUTE = has('execute')
const VALIDATE = has('validate')
const ROLLBACK = arg('rollback')
const CONFIRM  = arg('confirm')
const REPORT   = arg('report')
const ACTOR    = arg('actor') ?? process.env.USERNAME ?? process.env.USER ?? null

if (TARGET !== 'emulator' && TARGET !== 'production') fail('Pass --target=emulator or --target=production (no implicit target).')
if (!EVENT) fail('Pass --event=<eventSlug>. The migration runs one explicitly selected event at a time.')
if ([EXECUTE, VALIDATE, !!ROLLBACK].filter(Boolean).length > 1) fail('Choose ONE of --execute, --validate, --rollback.')
if (ROLLBACK && CONFIRM !== EVENT) fail(`Rollback requires --confirm=${EVENT} (repeat the event slug exactly).`)
if (TARGET === 'emulator') {
  if (!process.env.FIRESTORE_EMULATOR_HOST) fail('--target=emulator requires FIRESTORE_EMULATOR_HOST.')
  if (!(process.env.GCLOUD_PROJECT ?? 'demo-registerdesk').startsWith('demo-')) fail('Emulator project id must start with demo-.')
} else if (process.env.FIRESTORE_EMULATOR_HOST) {
  fail('FIRESTORE_EMULATOR_HOST is set; refusing --target=production.')
}

const envFile = path.resolve(process.cwd(), '.env.local')
if (TARGET === 'production' && fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf-8').split(/\r?\n/)) {
    const m = line.match(/^([A-Z_][A-Z0-9_]*)\s*=\s*(.*)$/)
    if (m && !process.env[m[1]!]) process.env[m[1]!] = m[2]!.trim().replace(/^["']|["']$/g, '')
  }
}
if (TARGET === 'production' && (process.env.FIRESTORE_EMULATOR_HOST || process.env.FIREBASE_AUTH_EMULATOR_HOST)) {
  fail('An emulator host variable is set (after loading .env.local); refusing --target=production.')
}

async function main() {
  if (TARGET === 'production') {
    const key = process.env.FIREBASE_SERVICE_ACCOUNT_KEY
    if (!key) fail('FIREBASE_SERVICE_ACCOUNT_KEY is not set.')
    const sa = JSON.parse(Buffer.from(key!, 'base64').toString('utf-8')) as { project_id?: string }
    if (!sa.project_id || CONFIRM_PROJECT !== sa.project_id) fail(`--confirm-project=${sa.project_id ?? '<unknown>'} is required for a production run.`)
  }
  const m = await import('@/lib/registrations/teamMembersMigration')
  const out = ROLLBACK
    ? await m.rollbackTeamMembersRun({ eventSlug: EVENT!, runId: ROLLBACK, confirm: CONFIRM!, actor: ACTOR ?? undefined })
    : VALIDATE
      ? await m.validateEventTeamMembers(EVENT!)
      : await m.migrateEventTeamMembers({ eventSlug: EVENT!, execute: EXECUTE, actor: ACTOR ?? undefined })
  const text = JSON.stringify(out, null, 2)
  console.log(text)
  if (REPORT) fs.writeFileSync(path.resolve(REPORT), text)
  const bad = 'ok' in out ? !out.ok : 'counts' in out && ('errors' in out.counts ? out.counts.errors > 0 : false)
  process.exit(bad ? 2 : 0)
}

main().catch(err => { console.error(err); process.exit(1) })
