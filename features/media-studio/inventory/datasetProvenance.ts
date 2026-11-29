// RD-STORAGE Commit 1 — dataset provenance and freshness for the offline inventory pipeline.
//
// The signed dataset is verified at import, but until now nothing tied what happened AFTER the import to it: the
// emulator documents and the storage fixture were unauthenticated, and reports / merged reports / plans did not record
// which dataset they came from or how old it was. A stale dataset, or an emulator changed after the import (the
// development server, a manual edit, a second import), produced a plausible plan.
//
// Now:
//   • the importer writes a SIGNED import marker (HMAC, its own artifact domain) into the dedicated emulator project:
//     dataset id, extraction time, the dataset's own integrity tag, the fixture's SHA-256 and a digest of EVERY
//     imported document as read back from the emulator;
//   • a scan re-reads the emulator, recomputes the digest and refuses unless the marker verifies, the digest and the
//     fixture match, and the dataset is not older than MAX_DATASET_AGE_FOR_SCAN_MS;
//   • the provenance travels in every report's environment; a merge refuses mixed or stale datasets; a plan is
//     NOT_READY when its dataset is older than MAX_DATASET_AGE_FOR_PLAN_MS.
// Times are compared as UTC epoch milliseconds from ISO-8601 strings that carry an explicit zone (Z or ±hh:mm), so the
// result never depends on the machine's time zone.

import { createHash } from 'node:crypto'
import { canonicalJson, readSignedArtifactText, serializeSignedArtifact } from './integrity'
import { INVENTORY_COLLECTIONS, type EmulatorFirestore } from './emulatorFirestore'

export {
  MAX_DATASET_AGE_FOR_SCAN_MS, MAX_DATASET_AGE_FOR_PLAN_MS, FUTURE_SKEW_MS, isoToEpochMs, datasetFreshnessError, isDatasetProvenance,
  type DatasetProvenance,
} from './provenanceRules'
import { MAX_DATASET_AGE_FOR_SCAN_MS, datasetFreshnessError, isDatasetProvenance, type DatasetProvenance } from './provenanceRules'

export const IMPORT_MARKER_COLLECTION = 'system' as const
export const IMPORT_MARKER_ID = '_inventoryImport'
export const IMPORT_MARKER_KIND = 'registerdesk.inventoryImportMarker' as const

/**
 * SHA-256 over every document of the five inventory collections (the marker itself excluded), as READ BACK from the
 * emulator — so the importer and the scan compute it through the same decode path. Order-independent of the
 * emulator's listing (sorted), bounded by the dataset size.
 */
export async function inventoryCollectionsDigest(reader: EmulatorFirestore): Promise<{ digest: string; documentCount: number }> {
  const lines: string[] = []
  for (const c of INVENTORY_COLLECTIONS) {
    let after: string | null = null
    for (;;) {
      const page = await reader.queryPage({ collection: c, equals: [], startAfterId: after, limit: 300 })
      if (page.length === 0) break
      for (const d of page) {
        if (c === IMPORT_MARKER_COLLECTION && d.id === IMPORT_MARKER_ID) continue
        lines.push(`${c}/${d.id}\t${canonicalJson(d.data)}`)
      }
      after = page[page.length - 1].id
      if (page.length < 300) break
    }
  }
  lines.sort()
  const h = createHash('sha256')
  for (const l of lines) h.update(l).update('\n')
  return { digest: h.digest('hex'), documentCount: lines.length }
}

interface MarkerPayload extends DatasetProvenance {
  kind: typeof IMPORT_MARKER_KIND; schemaVersion: 1
  projectId: string; collectionsDigest: string; documentCount: number; importedAt: string
}

/** Builds the signed marker document (one string field holding the signed artefact text). */
export async function buildImportMarker(p: {
  reader: EmulatorFirestore; integrityKey: Uint8Array; projectId: string; provenance: DatasetProvenance; nowMs: number
}): Promise<{ data: { signedMarker: string }; collectionsDigest: string; documentCount: number }> {
  if (!isDatasetProvenance(p.provenance)) throw new Error('invalid dataset provenance for the import marker')
  const { digest, documentCount } = await inventoryCollectionsDigest(p.reader)
  const payload: MarkerPayload = {
    kind: IMPORT_MARKER_KIND, schemaVersion: 1, ...p.provenance,
    projectId: p.projectId, collectionsDigest: digest, documentCount, importedAt: new Date(p.nowMs).toISOString(),
  }
  return { data: { signedMarker: serializeSignedArtifact('import-marker', payload, p.integrityKey) }, collectionsDigest: digest, documentCount }
}

export type MarkerVerdict = { ok: true; provenance: DatasetProvenance } | { ok: false; error: string }

/**
 * Before a scan: the marker must exist and verify under the integrity key, belong to this project, match the fixture
 * the scan was given, match the emulator's CURRENT documents, and the dataset must be fresh enough.
 */
export async function verifyImportMarker(p: {
  reader: EmulatorFirestore; integrityKey: Uint8Array; projectId: string; fixtureSha256: string; nowMs: number
  maxAgeMs?: number
}): Promise<MarkerVerdict> {
  const doc = await p.reader.getDocument(IMPORT_MARKER_COLLECTION, IMPORT_MARKER_ID)
  const text = doc && typeof doc.signedMarker === 'string' ? doc.signedMarker : null
  if (!text) return { ok: false, error: 'the emulator holds no import marker — import the dataset with scripts/import-inventory-dataset.ts first' }
  const v = readSignedArtifactText('import-marker', text, p.integrityKey)
  if (!v.ok) return { ok: false, error: `the import marker does not verify (${v.error})` }
  const m = v.payload as unknown as MarkerPayload
  if (m.kind !== IMPORT_MARKER_KIND || m.schemaVersion !== 1) return { ok: false, error: 'the import marker has an unsupported kind or version' }
  if (m.projectId !== p.projectId) return { ok: false, error: 'the import marker belongs to a different emulator project' }
  const provenance: DatasetProvenance = { datasetId: m.datasetId, extractedAt: m.extractedAt, datasetTag: m.datasetTag, fixtureSha256: m.fixtureSha256 }
  if (!isDatasetProvenance(provenance)) return { ok: false, error: 'the import marker carries invalid provenance' }
  if (m.fixtureSha256 !== p.fixtureSha256) return { ok: false, error: 'the storage fixture is not the one written by this import (modified or replaced)' }
  const now = await inventoryCollectionsDigest(p.reader)
  if (now.digest !== m.collectionsDigest || now.documentCount !== m.documentCount) {
    return { ok: false, error: 'the emulator data changed after the import (documents added, removed or modified) — re-import the dataset' }
  }
  const fresh = datasetFreshnessError(m.extractedAt, p.nowMs, p.maxAgeMs ?? MAX_DATASET_AGE_FOR_SCAN_MS)
  if (fresh) return { ok: false, error: fresh }
  return { ok: true, provenance }
}
