# RD-STORAGE-07 Phase 2C.4: Sanitized inventory extractors

**Status:** implemented and tested locally, 2026-11-18; part of **RD-STORAGE Commit 1** (the reviewed inventory baseline; production still locked: every production factory refuses and `PRODUCTION_ACTIVATION.approved` is `false`).

**Update (RD-STORAGE Commit 1):** this phase shipped with fake sources only. The production-shaped clients have since
been implemented in a **locked** state (the Firestore REST client and identity evidence, RD-STORAGE-09 WP-1/WP-2; the R2
SigV4 session and S3 client, WP-7) — none can reach production. Statements below marked **PROPOSED — NOT
IMPLEMENTED** describe the original phase; RD-STORAGE-09 §1.2 has the current status. No production system,
Cloudflare, Vercel or Google Cloud account was accessed.

## 1. Architecture and trust boundaries

```
 ┌── extraction boundary (future: Cloud Shell, keyless — PROPOSED) ──┐      ┌── local machine, no production identity ───────────────┐
 │ Firestore metadata extractor  ── FirestoreMetadataSource (DI)     │      │ dataset validator (strict)                              │
 │   5 allow-listed paths · field masks · projection · findings      │ JSON │ emulator importer ── loopback demo- emulator only        │
 │ R2 metadata extractor         ── R2MetadataSource (DI)            │ ───► │   + fake-storage fixture                               │
 │   LIST + HEAD only · metadata contract                            │      │ inventory wrapper (2C.2) → merge (2C.2.1) → planner (2B.2)│
 └───────────────────────────────────────────────────────────────────┘      └────────────────────────────────────────────────────────┘
        sources in THIS phase: in-memory fakes only (fakeSources.ts)
```

**Code** (`features/media-studio/inventory/extraction/`):

| File | Role |
|---|---|
| `datasetSchema.ts` | Schema, allow-lists, strict validator, fixture conversion |
| `firestoreMetadataExtractor.ts` | Source interface, path allow-list, projection, resumable extraction |
| `r2MetadataExtractor.ts` | Source interface, metadata contract, extraction |
| `fakeSources.ts` | The only sources (full raw documents with sensitive fields; objects with bodies and EXIF) |
| `emulatorSeeder.ts` | The **only writer**: loopback `demo-` emulator, 5 collections, PATCH plus test-only reset |
| `datasetImporter.ts` | Validate → completeness gate → empty-emulator check → write → fixture |

**CLI:** `scripts/import-inventory-dataset.ts` (importer only). There is no extraction CLI, because a
production extraction is not implemented.

**Trust boundaries**
- **Extractor:** projection by field is code-enforced (masks are a projection, not access control).
  In production it would be backed by read-only IAM; that is PROPOSED.
- **Dataset:** a strictly validated file, the only thing that crosses.
- **Importer and scanner:** no production identity at all. Network is limited to the loopback
  emulator; module, file and network guards come from 2C.2.
- **The reconciliation schema is unchanged.** The sanitized records are exactly what the engine
  reads, so no incompatibility exists.

## 2. Firestore field allow-list

Every retained field is consumed by the engine or the isolated reader.

| Collection | Required | Optional | Why retained |
|---|---|---|---|
| `mediaGalleries/*` | galleryId, organizerUid, eventId, eventSlug | — | Event enumeration and resume cursor; asset query keys; ownership |
| `events/{slug}` | uid, draftId | lifecycleStatus, status (legacy), moderationStatus | Ownership cross-check; `deriveLifecycleStatus`; public gate (lifecycle and takedown) |
| `system/businessConfiguration` | — | `mediaStudio.publicGalleryEnabled` | Global gallery switch (other sections are code defaults; no other field affects eligibility) |
| `mediaSettings/{uid}` | — | `eventLimitOverrides.<eventId>.publicGalleryEnabled` | Per-event gallery switch. Other override limits are dropped; overrides without the switch are omitted. |
| `mediaAssets` (queried per organizer, event and status) | assetId, organizerUid, eventId, eventSlug, status, visibility; `renditions.{medium,thumbnail}.path` (ready photos) | `renditions.*.{size, mimeType, etag}`, `publicCopies.{medium,thumbnail}.{path, sourceEtag, confirmedAt→ms}` | Eligibility, source version, type and size checks, confirmation validity |

**Source field masks for the future adapter** (`SOURCE_FIELD_MASKS`). The fake ignores them, and the
extractor projects regardless. Dynamic-key maps (`eventLimitOverrides`) can't be masked per key, so
only the boolean is kept.

**Findings.** Missing or invalid required fields become dataset findings. The record is kept (with
`null`) and never dropped.

| Code | Severity | Meaning |
|---|---|---|
| `MISSING_REQUIRED_FIELD`, `INVALID_FIELD_VALUE` | investigation | A required field is absent or malformed |
| `OWNERSHIP_MISMATCH` | investigation | Gallery and event disagree |
| `ASSET_EVENT_MISMATCH` | investigation | An asset's slug differs from its gallery's |
| `EVENT_RECORD_MISSING` | investigation | The gallery's event record doesn't exist |
| `DOCUMENT_TOO_LARGE` | investigation + incompleteness | Oversized document; a stub is kept for galleries |
| `UNSAFE_IDENTIFIER` | permanent stop | An id can't be recorded safely |
| `UNKNOWN_SOURCE_FIELD` | notice | A field *name* not in the allow-list or the known-excluded list. The value is never read out. |

## 3. Excluded sensitive fields (never exported)

- **`events/{slug}`:**
  - the entire `eventDetails`: organizer name, email, phone and bio; support contacts; venue address;
    online meeting URL, ID and **passcode**; integration webhooks; speakers;
  - `accessControl`: **approvedContacts** (names, mobiles, emails) and **inviteCode**;
  - `pricing`, `publishAgreement` (acceptedBy);
  - cancel and moderation reasons and actors; everything else.
- **`system/businessConfiguration`:** all of `branding` (platform contacts and legal name), `fees`,
  `payments`, `settlements`, `licensing`, `wallet`, `communication`, `_meta.updatedBy`, and every
  other `mediaStudio` field (including prices).
- **`mediaSettings`:** `branding` (uploadedBy), every non-switch override limit, preferences.
- **`mediaAssets`:** **originalFilename**, **uploadedBy**, checksum, `renditions.original`,
  width/height, bytes, profile, album, gallery, cleanup fields, timestamps, download count.
- **`mediaGalleries`:** name, description, createdBy, counts, timestamps.
- **Never read at all:** every other collection (registrations, payments, payouts, attendees and
  the rest). The path allow-list trips before the source is called.

## 4. R2 metadata contract

- **`R2MetadataSource`** has exactly `bucketIdentity()`, `list(side, prefix, cursor, limit)` →
  `{key, size, etag, lastModified}`, and `head(side, key)` → `{key, size, contentType, etag,
  lastModified}`.
- **No member** can read bodies, copy, write, delete, sign or build a URL. The fake is wrapped in a
  tripwire proxy, so `getObject`, `body`, `signedUrl` and `publicUrl` throw.
- **Contract check:** any extra field in a LIST or HEAD result (body, URL, EXIF, signedUrl) is a
  **tripwire**.
- **Private side:** HEAD of exactly the medium/thumbnail keys of **ready** photos. `NOT_FOUND` stays
  absent, which the engine reports as missing. **Originals are never inspected.**
- **Public side:** a full LIST of every event's approved prefixes, then a HEAD per object for its
  type.
- An object without a type or version is an error plus incompleteness. Nothing is invented.

## 5. Dataset schema (`registerdesk.sanitizedInventoryDataset`, v1)

| Field | Content |
|---|---|
| `datasetId` | `ds_<time36>_<hex8>` |
| `source` | `{kind:'fake', projectId, environment}` |
| `storage` | `{kind:'fake', privateBucket, publicBucket}` |
| `extractedAt` / `updatedAt` | timestamps |
| `scope` | `{kind:'all'}` |
| `limits` | `galleryPageSize, maxGalleriesPerRun, maxAssetsPerEvent, maxRecords, maxDocumentBytes, maxObjectsPerPrefix` |
| `extraction` | `firestore{state: in_progress\|exhausted\|stopped, nextGalleryCursor, runs, pagesRead}`, `r2{state, prefixesListed, objectsHeaded}` |
| `records` | `galleries, events, businessConfiguration, mediaSettings, mediaAssets` (the allow-list only) |
| `objects` | `private[]`, `public[]` (the metadata contract only) |
| `findings`, `errors`, `incomplete` | Errors carry a **cause class only**, never source messages |
| `totals` | Recomputed and checked |

**The validator refuses:**
- unknown fields at every level;
- any value that looks like contact data, a URL, a bearer token or a signed request;
- duplicate document ids or object keys;
- altered totals, and inconsistent extraction states, including an **invalid resume cursor** (it
  must equal the last extracted gallery);
- **undeclared** ownership inconsistencies;
- record-count and per-record size limit breaches.

**Error messages name paths, never values.**

## 6. Emulator importer

```
# RD-STORAGE Commit 1: run through the offline launcher (it asks for the integrity key and hands it over in memory);
# the project must be a dedicated demo-rdinv-… project (demo-registerdesk is refused). The import also writes the
# signed import marker that every later scan verifies (RD-STORAGE-05).
JITI_TSCONFIG_PATHS="$PWD/tsconfig.json" node node_modules/jiti/lib/jiti-cli.mjs scripts/inventory-offline.ts import \
  --emulator --firestore-emulator-host 127.0.0.1:18086 --project demo-rdinv-local \
  --dataset <dataset.json> --fixture-out <storage-fixture.json> [--allow-incomplete-test-only] [--reset-emulator-test-only]
```

**Before anything is written, it:**
1. checks the arguments and the environment (2C.2 refusals);
2. arms the module and network guards;
3. requires the dataset and fixture to be outside the repository;
4. validates **the whole dataset**;
5. refuses an incomplete one unless `--allow-incomplete-test-only` is given;
6. checks the fixture conversion;
7. refuses a **non-empty emulator** unless `--reset-emulator-test-only`, which calls the emulator's
   own clear-data endpoint.

**Writing:** null fields are omitted, so a missing field stays missing.

**Output:** the fake-storage fixture for `scripts/inventory-emulator.ts`.

**Exit codes:** 0 clean · 1 imported but investigation required (non-notice findings, or the
incomplete override) · 2 refused · 3 tripwire.

## 7. Security tests

**`inventoryExtraction.test.ts` (20 tests).**
- **Path guards:** the static import boundary; the path allow-list (registrations, payments,
  payouts, attendees, other `system` documents and traversal all trip).
- **Projection:** exact projection and field masks; zero canary values in the dataset.
- **Field handling:** unknown fields (notice by name; rejected in the dataset); missing and invalid
  required fields kept with findings; declared vs undeclared ownership.
- **Validation:** duplicates; schema, kind and totals; sensitive values rejected without echo;
  oversized documents; record limits.
- **Resume:** interrupted extraction resumes and equals a single run; invalid resume cursor and
  tampering are refused.
- **R2:** the metadata contract; object-content, signed-URL and public-URL tripwires; leaking sources
  trip.
- **Importer:** non-loopback and production-project refusals and request allow-list; validate before
  write; incomplete gate; no silent overwrite; source error messages never leak.
- **End to end** (see the next part).

**`inventoryExtractionIsolation.test.ts` (3 tests, child processes).**
- **Probe:** 21+ attempts all BLOCKED. Firebase Admin `initializeApp` and `applicationDefault`;
  Google credential lookup; the metadata server; `S3Client`; the presigner; Sentry; Google, R2,
  Cloudflare, Vercel and Firestore fetches; sockets; DNS; R2 source content and URL access; an
  out-of-allow-list path.
- **Importer refusals:** 11 cases, all exit 2 with no request made.
- **Full CLI chain:** import → inventory (interrupted + resumed) → merge (authenticated by checkpoint
  sha256) → plan, under an independent outer tripwire. **Every produced file, the emulator contents
  and every log line contain no sensitive value.**

**Seeded world and exact outcome**
- 6 events, 7 galleries (one event with two galleries), 10 assets.
- Sensitive canaries everywhere, including a `registrations` collection.
- Plan: ALREADY_CONFIRMED 2 · COPY_REQUIRED 4 · INVESTIGATION_REQUIRED 2 (a missing recorded ETag; a
  missing private source) · NOT_ELIGIBLE 12 (private, draft, taken down, override off, deleted,
  pending).
- 490,000 known bytes; 1 orphaned public object; NOT_READY.

**Verified also against the real Firestore emulator** (Firestore-only, port 18086):
- import; refused re-import; test-only reset;
- 3 scan segments with interrupt and resume; authenticated merge (complete);
- identical plan;
- emulator held exactly 6 events, 7 galleries, 10 assets, 2 settings and 1 system document;
  registrations 0;
- no canary in any artefact or log.

## 8. Limitations

- **Field masking is code-enforced.** IAM cannot restrict fields or collections (RD-STORAGE-06 §3). A
  future production adapter must pass the masks, and the extractor's own projection plus the
  validator are the backstop.
- **Per-status asset queries mirror the engine** (`ready`, `pending`, `deleted`). A record in any
  other status is not extracted (also true of the engine). None exists today.
- **`UNKNOWN_SOURCE_FIELD` relies on a hand-maintained known-excluded list.** New source fields
  surface as notices, never as exports.
- **The value deny-patterns are a backstop, not a classifier.** The allow-list is the primary
  control.
- **The dataset is integrity-checked but not signed.** Authenticity of a dataset file in transit
  would need a hash recorded out of band (PROPOSED).
- **R2 extraction is a single run.** Only Firestore extraction is resumable.

## 9. Future keyless authentication design (PROPOSED — NOT IMPLEMENTED)

- A Firestore REST adapter for `FirestoreMetadataSource`. It runs in **Cloud Shell**, impersonating
  `rd-inventory-extractor@registerdesk-c91a3.iam.gserviceaccount.com`, which holds time-bound
  `roles/datastore.viewer`; the owner holds time-bound Token Creator on that account only.
- It obtains short-lived tokens through impersonation, **never** `lib/firebase/admin`, `lib/env`,
  `FIREBASE_SERVICE_ACCOUNT_KEY`, `GOOGLE_APPLICATION_CREDENTIALS` or the metadata server.
- It **pins the principal** (the impersonation target) before the first read, checks
  `testIamPermissions` (no write permission), and sends `SOURCE_FIELD_MASKS` with every request.
- It reuses the 2C.2 network guard with an allow-list of `firestore.googleapis.com` and the IAM
  credentials endpoint only.
- Output: the same dataset, removed from Cloud Shell `$HOME` after transfer.

## 10. Future R2 adapter designs (PROPOSED — NOT IMPLEMENTED; neither assumed secure)

**A. Temporary credentials.**
- A short-lived parent token (Object Read only, the two buckets). A **locally signed** temporary
  credential limited to **ListObjectsV2 + HeadObject** on `events/`, with the shortest TTL.
- *Must first be verified:* that action narrowing really excludes `GetObject`. The docs show action
  narrowing via local signing but not this exact set (RD-STORAGE-06 §4). If it can't be verified,
  this design is rejected or the GET exposure is explicitly accepted.

**B. Metadata-only Worker.**
- A Worker with R2 bindings exposing only authenticated `list` (with `httpMetadata`) and `head`,
  which returns no body. The binding has full bucket access, so **the Worker's code is the
  boundary**: it needs review, authentication (for example Access or a service token) and
  deployment approval.

Both implement `R2MetadataSource`, so the contract tests apply unchanged.

## 11. Approvals still required before any production access

1. All RD-STORAGE-06 §10 infrastructure steps: Preview separation and credential rotation, the
   extractor service account with time-bound viewer, Token Creator for the owner, optional Data
   Access logs, and R2 parent and temporary credentials or a Worker.
2. Implementation and review of the production Firestore adapter (§9) and the chosen R2 adapter
   (§10), each emulator-tested against the same contract tests.
3. Verification that R2 action narrowing excludes `GetObject`, or a decision on the Worker.
4. A canary extraction of one event, with the owner reviewing the dataset for any personal data,
   before a full extraction.
5. Teardown and dataset destruction after the plan is reviewed.
