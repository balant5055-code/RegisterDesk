// RD-STORAGE-07 Phase 2C.4 — imports a SANITIZED dataset into the local Firestore EMULATOR and
// produces the fake-storage fixture for the Phase 2C.2 inventory wrapper.
//
// Order: P2.3 A3 verify the HMAC-SHA-256 integrity block with the in-memory integrity key (unsigned,
// altered or wrongly-keyed datasets are refused; nothing in the dataset is trusted before) → validate
// the WHOLE dataset (schema, sensitive values, duplicates, ownership, totals) → completeness gate (refused unless the explicit test-only override) → refuse a non-empty emulator
// (unless the explicit test-only reset) → write. Nothing is written if any check fails.

import { createHash } from 'node:crypto'
import { verifyArtifact } from '../integrity'
import { IMPORT_MARKER_COLLECTION, IMPORT_MARKER_ID, buildImportMarker, type DatasetProvenance } from '../datasetProvenance'
import type { EmulatorFirestore } from '../emulatorFirestore'
import { NOTICE_CODES, datasetToStorageFixture, isDatasetComplete, validateDataset, type DatasetFindingCode, type SanitizedDataset } from './datasetSchema'
import type { EmulatorSeeder } from './emulatorSeeder'

export interface ImportResult {
  datasetId: string
  written: { galleries: number; events: number; businessConfiguration: number; mediaSettings: number; mediaAssets: number }
  fixture: ReturnType<typeof datasetToStorageFixture>
  /** RD-STORAGE Commit 1 — the EXACT fixture text to write (its SHA-256 is what the import marker records). */
  fixtureText: string
  fixtureSha256: string
  provenance: DatasetProvenance
  /** Whether the signed import marker was written (always, when `marker` was supplied). */
  markerWritten: boolean
  complete: boolean
  /** Counts only — never values. Non-notice findings mean the inventory needs investigation. */
  findings: Partial<Record<DatasetFindingCode, number>>
  investigationRequired: boolean
}
export class ImportRefusal extends Error { constructor(public reasons: string[]) { super(`import refused: ${reasons.slice(0, 5).join('; ')}`); this.name = 'ImportRefusal' } }

export async function importDataset(p: {
  raw: unknown
  /** P2.3 A3 — the integrity key, supplied in memory by the calling workflow (never read from the dataset). */
  integrityKey: Uint8Array
  seeder: EmulatorSeeder
  allowIncompleteTestOnly?: boolean
  resetTestOnly?: boolean
  /**
   * RD-STORAGE Commit 1 — write the SIGNED import marker after the documents (the CLI always supplies it; a scan
   * refuses an emulator without a valid marker). `reader` reads the same emulator back to fingerprint it.
   */
  marker?: { reader: EmulatorFirestore; projectId: string; nowMs?: number }
}): Promise<ImportResult> {
  const auth = verifyArtifact('dataset', p.raw, p.integrityKey)
  if (!auth.ok) throw new ImportRefusal([`dataset: integrity check failed — ${auth.error}`])
  const v = validateDataset(auth.payload)
  if (!v.ok) throw new ImportRefusal(v.errors)
  const d: SanitizedDataset = v.dataset
  if (!d.storage || d.extraction.r2.state === 'not_started') throw new ImportRefusal(['the dataset has no storage metadata (run the storage extraction first)'])
  const complete = isDatasetComplete(d)
  if (!complete && !p.allowIncompleteTestOnly) {
    throw new ImportRefusal([`the dataset is incomplete (${d.incomplete.length} incompleteness entr${d.incomplete.length === 1 ? 'y' : 'ies'}, ${d.errors.length} error(s)); refusing without the test-only override`])
  }
  const fixture = datasetToStorageFixture(d)             // throws before any write if an object cannot be represented

  if (p.resetTestOnly) await p.seeder.resetTestOnly()
  else if (!(await p.seeder.isEmpty())) throw new ImportRefusal(['the emulator already holds inventory data — refusing to overwrite (use a clean emulator, or the test-only reset)'])

  const written = { galleries: 0, events: 0, businessConfiguration: 0, mediaSettings: 0, mediaAssets: 0 }
  for (const g of d.records.galleries) { await p.seeder.write('mediaGalleries', g.id, { galleryId: g.galleryId, organizerUid: g.organizerUid, eventId: g.eventId, eventSlug: g.eventSlug }); written.galleries++ }
  for (const e of d.records.events) { await p.seeder.write('events', e.id, { uid: e.uid, draftId: e.draftId, lifecycleStatus: e.lifecycleStatus, status: e.status, moderationStatus: e.moderationStatus }); written.events++ }
  const bc = d.records.businessConfiguration
  if (bc?.present) { await p.seeder.write('system', 'businessConfiguration', { mediaStudio: bc.mediaStudio.publicGalleryEnabled === null ? {} : { publicGalleryEnabled: bc.mediaStudio.publicGalleryEnabled } }); written.businessConfiguration++ }
  for (const s of d.records.mediaSettings) { await p.seeder.write('mediaSettings', s.id, { eventLimitOverrides: s.eventLimitOverrides }); written.mediaSettings++ }
  for (const a of d.records.mediaAssets) {
    await p.seeder.write('mediaAssets', a.id, {
      assetId: a.assetId, organizerUid: a.organizerUid, eventId: a.eventId, eventSlug: a.eventSlug, status: a.status, visibility: a.visibility,
      renditions: { medium: a.renditions.medium, thumbnail: a.renditions.thumbnail },
      publicCopies: { medium: a.publicCopies.medium, thumbnail: a.publicCopies.thumbnail },
    })
    written.mediaAssets++
  }
  const fixtureText = JSON.stringify(fixture)
  const fixtureSha256 = createHash('sha256').update(fixtureText).digest('hex')
  const provenance: DatasetProvenance = { datasetId: d.datasetId, extractedAt: d.extractedAt, datasetTag: auth.tag, fixtureSha256 }
  let markerWritten = false
  if (p.marker) {
    const m = await buildImportMarker({ reader: p.marker.reader, integrityKey: p.integrityKey, projectId: p.marker.projectId, provenance, nowMs: p.marker.nowMs ?? Date.now() })
    await p.seeder.write(IMPORT_MARKER_COLLECTION, IMPORT_MARKER_ID, m.data)
    markerWritten = true
  }
  const findings: ImportResult['findings'] = {}
  for (const f of d.findings) findings[f.code] = (findings[f.code] ?? 0) + 1
  return {
    datasetId: d.datasetId, written, fixture, fixtureText, fixtureSha256, provenance, markerWritten, complete, findings,
    investigationRequired: d.findings.some(f => !NOTICE_CODES.has(f.code)) || !complete,
  }
}
