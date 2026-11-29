# RD-STORAGE-09 · P2.3 Production Read-Only Inventory: Execution Plan

> **Status:** readiness audit and execution plan only (2026-11-19). **No production inventory has run.**
>
> **Verdict: NOT READY TO EXECUTE.** The production read path is designed but not implemented. Section 11 lists what must be true first.
>
> **Revised 2026-11-25 (WP-7-C, documentation only):** §1.2 (status update; the 2026-11-19 table is kept as history), §1.3–§1.4, §3, §4.2, §6, §7, §9 and §10–§12 now describe the implemented R2 design B (three credentials). **The verdict is unchanged:** production is still locked (`PRODUCTION_ACTIVATION.approved = false`), and WP-11, WP-12 and the owner prerequisites remain open.
>
> **Revised again 2026-11-25 (final WP-7 documentation corrections, owner-approved):**
> - §2 (server-side masks), §4.1 (fd 3 token channel; one permission list), §6 (controls table; the Firestore checkpoint lifecycle), §7 (E5 key-list condition, E7 transfer, Firestore and R2-only resume keys), §8 (completed WP-4/WP-6/WP-9) and §9 (WP-8 bounded retry) now match the implementation;
> - **D11 is decided:** two separate WP-12 commits (§10.1, §11 G-3, §12).
>
> **What this plan covers:** the end-to-end design for the first real metadata inventory of Media Studio photo storage. Nothing in production would be modified.
>
> **How it was prepared:**
> - No Production or Preview, Firebase, R2, Cloudflare or Vercel resource was accessed.
> - The evidence is the repository's own code, its tests (run offline) and documents RD-STORAGE-04 to 09.
> - Where a fact comes from an earlier session and was not re-checked here, it is marked **[PRIOR, not re-verified]**.
>
> **Numbering note:** the number 09 is also used by `RD-STORAGE-09-NONPRODUCTION-ADAPTER-SECURITY-VERIFICATION.md`, a different document. This plan adds to it and replaces nothing in it.

**Status labels used throughout:**

| Label | Meaning |
|---|---|
| **IMPLEMENTED · TESTED OFFLINE** | Code exists and is exercised by tests against fakes, stand-ins or the local emulator |
| **PROTOTYPE** | Code exists but is not wired to a real transport or deployment |
| **DESIGNED ONLY** | The interface, contract or request shapes exist; the executable path throws or does not exist |
| **UNVERIFIED** | Depends on a cloud behaviour or owner fact that nobody has checked |
| **NOT STARTED** | No code or design exists |

---

## 1. Existing architecture and accepted components

### 1.1 Accepted architecture: "extract metadata, then scan offline" (architecture C)

Architecture C (RD-STORAGE-06 §8, RD-STORAGE-08 §7) is kept unchanged. The pipeline runs in three places.

```
PRODUCTION (read-only, keyless, field-masked)       OPERATOR MACHINE (no production identity)
┌──────────────────────────────────────────┐        ┌────────────────────────────────────────────────┐
│ Firestore extractor ── 5 allow-listed     │        │ import-inventory-dataset → local demo- emulator │
│   paths, field masks, organizer uid →     │ dataset│ + fake R2 store loaded from dataset objects      │
│   HMAC pseudonym                          │ ──────▶│ inventory-emulator (segmented scan, checkpoint)  │
│ R2 metadata extractor ── HEAD/LIST only,  │  v2    │ merge-reconcile-reports (--checkpoint)           │
│   medium/thumbnail photo keys only        │        │ plan-public-backfill --dry-run → READY_FOR_REVIEW│
└──────────────────────────────────────────┘        └────────────────────────────────────────────────┘
```

Only the left-hand box ever touches production. Everything after the dataset handoff already exists and runs with no production credentials.

### 1.2 Component status

#### Status update (2026-11-25)

Verified against the working tree on 2026-11-25: each file exists, and each listed test file is part of the Media Studio suite that passed. Production stays blocked by both locks (`AdapterNotApprovedError`, and `PRODUCTION_ACTIVATION.approved = false` in `productionActivation.ts`).

| Component | Files | Status (2026-11-25) | Evidence |
|---|---|---|---|
| Production Firestore source (WP-1) | `extraction/production/firestoreRestClient.ts`, `firestoreRestValues.ts` | IMPLEMENTED · TESTED OFFLINE (fakes; a local emulator run **[PRIOR]**). The production target is refused by both locks | `inventoryFirestoreRest.test.ts`, `inventoryFirestoreRestEmulator.test.ts` (opt-in) |
| Identity evidence and session (WP-2) | `extraction/production/identityEvidence.ts`, `identitySession.ts`, `tokenChannel.ts` | IMPLEMENTED · TESTED OFFLINE against a loopback stand-in. The production target is refused | `inventoryIdentity.test.ts` |
| Production guard profile, Cloud Shell environment check, activation lock (WP-3) | `inventory/productionNetworkPolicy.ts`, `cloudShellEnvironment.ts`, `productionActivation.ts` | IMPLEMENTED · TESTED OFFLINE. R2 hosts are admitted only through the WP-7 block (`r2NetworkPolicy.ts`, `productionR2Fetch`) and only once activated (W7-i) | `inventoryProductionNetwork.test.ts` |
| Production source and storage kinds (WP-4) | `extraction/datasetSchema.ts` | IMPLEMENTED · TESTED OFFLINE: source `firestore-rest`; storage `r2-temp-credentials` (and `metadata-worker`, which the orchestrator refuses) | `inventorySourceIdentity.test.ts` |
| Extraction CLI and orchestrator (WP-5) | `scripts/inventory-extract.ts`, `inventory/extractionOrchestrator.ts`, `hiddenPrompt.ts`, `outputPathPolicy.ts` | IMPLEMENTED · TESTED OFFLINE. The CLI refuses before any key prompt while production is locked | `inventoryExtractCli.test.ts` |
| Offline launcher (K-3) | `inventory/offlineLauncher.ts`, `scripts/inventory-offline.ts` | IMPLEMENTED · TESTED OFFLINE | `inventoryOfflineLauncher.test.ts` |
| R2 source, design B (WP-7) | `extraction/production/r2AccessPolicy.ts`, `r2Session.ts`, `r2S3Client.ts`, `extraction/r2MetadataExtractor.ts`, `inventory/publicHeadKeyList.ts` | IMPLEMENTED · TESTED OFFLINE against a local S3 stand-in. Cloudflare behaviour is UNVERIFIED (WP-11). The production target is refused by both locks | `inventoryR2Credential.test.ts`, `inventoryR2S3Client.test.ts`, `inventoryPublicHeadKeyList.test.ts`, `inventoryR2Hardening.test.ts` |
| `createProductionR2Source` | `extraction/production/r2ProductionAdapter.ts` | DESIGNED ONLY: still throws for both designs | `inventoryExtractCli.test.ts` |
| HMAC integrity (WP-9) | `inventory/integrity.ts` | IMPLEMENTED · TESTED OFFLINE | `inventoryIntegrity.test.ts`, `inventoryIntegrityBoundary.test.ts` |
| Transient retry (WP-8), count cross-check (WP-10) | `extraction/transientRetry.ts`, `extraction/countCrossCheck.ts` | IMPLEMENTED · TESTED OFFLINE | `inventoryTransientRetry.test.ts`, `inventoryCountCrossCheck.test.ts` |
| Metadata Worker (design A) | `inventory/worker/*` | PROTOTYPE. **Not a permitted R2 path** (D4 = B, W7-a) | `inventoryWorkerSecurity.test.ts` |
| Any run against a non-production Google or Cloudflare account | none | **NOT STARTED** (WP-11) | none |
| Any run against production | none | **NOT STARTED** | none |

**Offline test evidence, 2026-11-25:** the Media Studio suite (`features/media-studio/tests/`, 37 files) passes with the default command: 1504 passed, 12 skipped (the opt-in emulator suites and two platform-dependent tests). The Vitest config sets `maxWorkers: 4`. All of it is still **uncommitted** (WP-12).

#### Historical snapshot (audited 2026-11-19, superseded 2026-11-25)

Kept unchanged as the audit record. Where it conflicts with the status update above, the update applies.

| Component | Files | Status | Evidence |
|---|---|---|---|
| Reconciliation engine (read-only port) | `reconciliation/publicMediaReconciliation.ts`, `reconciliationReader.ts` | IMPLEMENTED · TESTED OFFLINE | `publicMediaReconciliation.test.ts` |
| Emulator-only CLI preflight | `reconciliation/cliPreflight.ts`, `scripts/reconcile-public-media.ts` | IMPLEMENTED · TESTED OFFLINE; run once against an isolated emulator **[PRIOR]** | `reconcileCliPreflight.test.ts` |
| Isolated wrapper, segmented scan, checkpoint | `inventory/isolatedInventoryReader.ts`, `inventoryScan.ts`, `inventoryGuards.ts`, `emulatorFirestore.ts`, `memoryObjectStore.ts`, `scripts/inventory-emulator.ts` | IMPLEMENTED · TESTED OFFLINE; verified against a real Firestore emulator **[PRIOR]** | `inventoryWrapper.test.ts`, `inventoryIsolation.test.ts` |
| Merge with completeness audit (M1–M4, E1–E6) | `inventory/reportMerge.ts`, `scripts/merge-reconcile-reports.ts` | IMPLEMENTED · TESTED OFFLINE | `inventoryMergeAudit.test.ts` |
| Dry-run backfill planner | `reconciliation/backfillPlanner.ts`, `scripts/plan-public-backfill.ts` | IMPLEMENTED · TESTED OFFLINE (`writesAuthorized: false`, no execution path) | `backfillPlanner.test.ts` |
| Sanitized dataset v2 schema and validator | `extraction/datasetSchema.ts` | IMPLEMENTED · TESTED OFFLINE, **fake source kind only**, gaps in §4 | `inventoryExtraction.test.ts`, `inventoryMinimization.test.ts` |
| Firestore metadata extractor | `extraction/firestoreMetadataExtractor.ts` | IMPLEMENTED · TESTED OFFLINE against fakes | `inventoryExtraction*.test.ts` |
| R2 metadata extractor and `restrictToApprovedKeys` | `extraction/r2MetadataExtractor.ts` | IMPLEMENTED · TESTED OFFLINE against fakes | `inventoryExtraction*.test.ts`, `inventoryMinimization.test.ts` |
| Organizer pseudonymization | `extraction/pseudonym.ts` | IMPLEMENTED · TESTED OFFLINE; key custody DESIGNED ONLY | `inventoryMinimization.test.ts` |
| Dataset importer (the only writer, demo emulator only) | `extraction/datasetImporter.ts`, `emulatorSeeder.ts`, `scripts/import-inventory-dataset.ts` | IMPLEMENTED · TESTED OFFLINE; real-emulator run **[PRIOR]** | `inventoryExtraction*.test.ts` |
| Keyless auth contract (evaluator) | `extraction/production/firestoreAuthContract.ts` | IMPLEMENTED as a pure evaluator; **collecting the evidence it evaluates is NOT STARTED** | `inventoryKeylessContract.test.ts` |
| **Production Firestore adapter** | `extraction/production/firestoreProductionAdapter.ts` | **DESIGNED ONLY.** The factory throws `AdapterNotApprovedError`. Request builders and verifiers are pure and never executed | `inventoryAdapterConformance.test.ts` |
| **Production R2 adapter** | `extraction/production/r2ProductionAdapter.ts` | **DESIGNED ONLY.** The factory throws | `inventoryAdapterConformance.test.ts` |
| Metadata Worker with Access JWT, and its client | `inventory/worker/*` | PROTOTYPE: local only, no wrangler config, never deployed; the client's transport is injected | `inventoryWorkerSecurity.test.ts` |
| Extraction CLI (production) | none | **NOT STARTED** | none |
| Any run against a non-production Google or Cloudflare account | none | **NOT STARTED** | none |
| Any run against production | none | **NOT STARTED** | none |

**Offline test evidence, 2026-11-19:** all 12 inventory, reconciliation and planner test files pass, 231 of 231 tests (`features/media-studio/tests/`). The suites cover the wrapper, isolation, extraction, extraction isolation, keyless contract, conformance, merge audit, minimization, worker security, reconciliation, CLI preflight and planner.

All of the above is part of **RD-STORAGE Commit 1** (the reviewed inventory baseline; production still locked: every production factory refuses and `PRODUCTION_ACTIVATION.approved` is `false`). **RD-STORAGE Commit 1 additions:** Node.js ≥ 22.15 is required (the module guard fails
closed otherwise); imports, resets and scans use a dedicated `demo-rdinv-…` emulator project only; every output is
judged by its real location and created exclusively; a signed import marker binds the emulator and the fixture to the
dataset, scans and merges refuse datasets older than 30 days, and plans are NOT_READY beyond 7 days. The Worker
prototype (`inventory/worker/*`, design A — rejected) is **not** part of Commit 1.

### 1.3 Decisions kept as they are

1. **Read-only is enforced by IAM, not Firestore rules.** Rules are bypassed by server credentials (RD-STORAGE-04I §1.1).
2. **Keyless Firestore identity:** an impersonated service account with a time-bound `roles/datastore.viewer`. No downloaded keys, no Workload Identity Federation, no fallback to the metadata server (RD-STORAGE-06 §2, -08 §4).
3. **Field masks plus an allow-list of 5 paths.** The `events/{slug}` documents hold attendee contacts, passcodes, invite codes and pricing, so whole-document access is not acceptable (RD-STORAGE-06 §3).
4. **Dataset v2:** organizer uid → `o_` + HMAC-SHA-256/96. `lastModified` is not collected. v1 is refused (RD-STORAGE-08 §1).
5. **R2 metadata only:** HEAD and LIST, medium/thumbnail photo keys only, never originals, never GetObject, never ListBuckets, never a LIST of the private bucket (RD-STORAGE-07 §4, -08 §5). *2026-11-25:* HEAD is limited to exact approved photo keys; LIST returns key names only, and includes one key-only listing of the whole public bucket for stray detection (W7-g, §3).
6. **Segmented scan with a stable `scanId`;** merge is refused on any overlap, gap or identity change. "Completed" means coverage, not health (RD-STORAGE-05 §7–8a).
7. **Planner is dry-run only.** Executing a backfill is a separate, later phase.

### 1.4 Contradictions between earlier documents, resolved here

The later documents replace RD-STORAGE-04I wherever they conflict.

| Topic | Earlier text | Binding resolution |
|---|---|---|
| Service-account name | `rd-inventory-reader` (04I §2) | **`rd-inventory-extractor@registerdesk-c91a3.iam.gserviceaccount.com`** (06–09) |
| Key fallback, `--env-file` with service-account credential | 04I §2, §7.2 | **Withdrawn.** Keys are refused (09 §2) |
| Whole-bucket Object Read token for the inventory | 04I §3 | **Withdrawn.** D4 = B (§4.2): three exact-scope temporary credentials. Design A and option D are rejected |
| R2 prefix scope | `events/` (06 §4) | **Never the broad `events/` prefix.** LIST covers the approved per-event photo prefixes plus one key-only listing of the whole public bucket (W7-g, credential A). HEAD covers only exact approved photo keys (credentials B and C; §3, §4.2) |
| A LIST of the private bucket ("private probe") | 04P §3d, 04I §3 | **Never in production.** In architecture C the probe runs against the local fake store |
| `lastModified` | collected (07 §4) | **Not collected** (08 §1) |
| Network allow-list | 04I / 07 / 08 all differ | Set by the chosen identity path (§4.1); never wider than `firestore.googleapis.com`, `oauth2.googleapis.com`, `cloudresourcemanager.googleapis.com`, plus the R2 endpoint of the chosen R2 path |
| Retention | 06 §9.7 vs 08 §8.4 | **Owner decision D10** (§12) |
| A "plan" gallery layer | 04P §3e | There is none (RD-LEGACY-01); the planner rule refers to nothing |

---

## 2. Production Firestore: what is read

**Identity requirements:**
- **Project:** `registerdesk-c91a3`. This is the only RegisterDesk project; there is no staging project.
- **Database:** `(default)`. Both must be given explicitly; never inferred, never `demo-*`.
- **Database check:** the extractor must confirm the database exists, using `GET projects/registerdesk-c91a3/databases/(default)` (`datastore.databases.getMetadata`), before any document read.

| Path | Operation | Field mask, server side (must be sent) | Kept in the dataset | Notes |
|---|---|---|---|---|
| `system/businessConfiguration` | `GET document` | `mediaStudio.publicGalleryEnabled` | that boolean | Read once per extraction |
| `mediaGalleries` | `runQuery`, order `__name__`, paged | `galleryId, organizerUid, eventId, eventSlug` | ids, organizer → pseudonym, eventId, eventSlug | Drives the resume cursor |
| `events/{slug}` | `GET document`, **only for slugs referenced by a gallery** | `uid, draftId, lifecycleStatus, status, moderationStatus` | slug, uid → pseudonym, the 4 status fields | **The mask is mandatory: these documents hold contacts, passcodes, invite codes and pricing** |
| `mediaSettings/{organizerUid}` | `GET document` | `eventLimitOverrides` (the per-event key is unknown, so a nested mask is impossible) | only `eventLimitOverrides.<eventId>.publicGalleryEnabled` | Other override limits are read into memory and dropped (residual, §6) |
| `mediaAssets` | `runQuery` where `organizerUid ==`, `eventId ==`, `status IN [ready, pending, deleted]` | `assetId, organizerUid, eventId, eventSlug, status, visibility, renditions.medium, renditions.thumbnail, publicCopies.medium, publicCopies.thumbnail` | ids, pseudonym, status, visibility, `{path,size,mimeType,etag}` per rendition, `{path,sourceEtag,confirmedAt}` per public copy | Dimensions inside a rendition map are dropped |

**Never read:** every other collection, including registrations, attendees, payments, wallet, licence orders, communications and audit logs. The extractor's path allow-list trips first (`firestoreMetadataExtractor.ts:27,47-51`).

**Never kept, even inside allowed documents:**
- `events`: `eventDetails`, `accessControl` (approvedContacts, inviteCode), `pricing`, `publishAgreement`, reasons and actors;
- `businessConfiguration`: everything except the one boolean;
- `mediaAssets`: `originalFilename`, `uploadedBy`, `checksum`, `renditions.original`, dimensions, bytes, profile, album, timestamps and cleanup fields;
- `mediaGalleries`: name, description, createdBy, counts.

**Server-side masks (WP-1, revised 2026-11-25):** the WP-1 REST client (`extraction/production/firestoreRestClient.ts`, request builders in `firestoreProductionAdapter.ts`) sends the approved mask on every read: `mask.fieldPaths` on each `GET document`, and `select` equal to the approved mask on each `:runQuery`. It refuses any outgoing request whose mask differs from the approved one.
- **Evidence:** source-verified. Tested offline against a stub that honours masks the way the server does (`inventoryFirestoreRest.test.ts`). A local Firestore emulator honouring `mask.fieldPaths` and `select` was reported in the WP-1 emulator run **[PRIOR]**.
- **Not yet observed:** server-side enforcement on a real Google project. That is WP-11; production remains locked.
- **Why it matters:** the in-process projection stays as a second layer. If the server ignored a mask, sensitive `events` fields would be read into the extractor's memory before that projection drops them.

**Index (UNVERIFIED):** the `mediaAssets` query (three equality/IN filters plus `__name__` order) may need a composite index in production. Check it before the canary run (G-10). Never create one during the inventory.

**Status gap (accepted):** assets with status `failed` are not queried, which matches the engine. Bytes held by failed uploads are out of scope for this inventory.

---

## 3. Production R2: what is inspected

| Bucket | Role | Operations | Keys |
|---|---|---|---|
| `registerdesk-assets` | **Private.** Shared with all app data: certificates, registration documents, attendee photos, reports, branding | **HEAD only**, with credential **C** | Exactly the `renditions.{medium,thumbnail}.path` of `status == 'ready'` assets from the dataset, each matching `^events/{slug}/photos/(medium\|thumbnail)/{uuid}.(jpg\|png\|webp\|avif)$` (`publicObjects.ts`). C is scoped to exactly these keys |
| `registerdesk-public` | Public copies (owner-reported to exist and be empty, with r2.dev off and no domain **[PRIOR, not re-verified]**; not configured in Vercel) | **LIST** with credential **A**: each `events/{slug}/photos/{medium\|thumbnail}/` prefix of every dataset gallery slug, plus **one key-only listing of the whole bucket** (W7-g). Then **HEAD** with credential **B**, only for the approved photo keys found under those prefixes | HEAD: same pattern. LIST returns key names only |

The R2 sequence (two credential bundles, the strict gate before HEAD) is in §7 E5; the credentials are in §4.2.

- **Recorded per object:** `key, size, contentType, etag`; `lastModified` is always null. **Never recorded:** bodies, URLs, custom metadata.
- **Strays** (O-2, `r2MetadataExtractor.ts`; tested offline):
  - A safe key **inside an approved per-event photo folder** that is not an approved photo key is recorded from the listing alone: key, size and listing ETag, with no content type. It gets an `OUTSIDE_ALLOW_LIST` finding, is **never HEADed**, and the stage continues.
  - A key **outside every approved folder** of the dataset, or a photo key of an event outside this extraction, is only **counted**. It is never HEADed, never recorded, and leaves the dataset **incomplete**.
- **Never used:** GetObject, presigning, PutObject, CopyObject, multipart, DeleteObject, ListBuckets, bucket configuration, a LIST of the private bucket, originals.
- **Known limitations of the current design (revised 2026-11-25):**
  - **Private orphans** (objects with no Firestore record) can't be detected, because the private bucket is never listed. This is accepted; listing it would expose every app key.
  - **The strict gate (F-4 Option 1, owner-approved)** replaces "one stray key aborts the run", which O-2 fixed. Any R2 incompleteness found while listing stops the stage **before credential B is requested**: nothing is HEADed, and the published dataset is incomplete, so the importer refuses it. This covers:
    - a stray outside the approved folders;
    - a truncated listing (more than `maxObjectsPerPrefix`, or more than `maxRecords` in the whole-bucket listing);
    - a failed listing;
    - the record limit;
    - an unsafe listed key;
    - a slug that can't form a prefix.

    Before the production run, the owner checks the public bucket's contents in the Cloudflare dashboard (F-4 Option 4).
  - **The R2 stage is not resumable mid-stage, but it never needs Firestore again.** A failed or stopped stage is rerun from the signed Firestore checkpoint, with fresh credentials and a fresh listing (§7).
  - **ETags** are normalized to one unquoted form before comparison (`reconciliation/etagNormalization.ts`): a weak `W/` ETag stays distinct, and an empty or quote-only value has no version. This is tested offline. The form R2 actually returns over S3 HEAD has not been observed yet (WP-11).

---

## 4. Identities and permissions

### 4.1 Firestore: keyless impersonation (decided; not provisioned)

| Item | Requirement |
|---|---|
| Principal | `rd-inventory-extractor@registerdesk-c91a3.iam.gserviceaccount.com`. It has no keys, and an org policy or owner check confirms none can be created during the window |
| Role | `roles/datastore.viewer` on the project, with an **IAM Condition `request.time < <window end>`** (hours, not days) |
| Operator | Owner account gets time-bound `roles/iam.serviceAccountTokenCreator` on **that service account only** |
| Where it runs | **Recommended: Google Cloud Shell.** Local gcloud is broken (no Python) **[PRIOR]** |
| Token handling (WP-2, implemented offline) | `gcloud auth print-access-token --impersonate-service-account=…` is passed to the extractor on **fd 3 as a pipe** (`extraction/production/tokenChannel.ts`), never through env, a file, a command-line argument or stdin. Stdin stays the interactive terminal for the hidden prompts. Windows is refused before fd 3 is touched, so the extractor runs in Cloud Shell (Linux). The extractor therefore needs no `google-auth-library`, which the module guard forbids (RD-STORAGE-10 §1) |
| Checks before any document read (all must pass, or the run stops with zero reads) | (1) `oauth2.googleapis.com/tokeninfo`: email equals the approved principal and the token expires within the window. (2) `cloudresourcemanager.googleapis.com … :testIamPermissions`: returned set ⊆ {`datastore.entities.get`, `datastore.entities.list`, `datastore.databases.get`, `datastore.databases.getMetadata`} and includes `entities.get` and `entities.list`. (3) The database metadata GET from §2 succeeds for the exact project and database. The results are fed to the existing `evaluateKeylessAuth` (`firestoreAuthContract.ts`) |
| Forbidden | `FIREBASE_SERVICE_ACCOUNT_KEY`, `GOOGLE_APPLICATION_CREDENTIALS`, any service-account key, ADC built on a `service_account` source, the metadata server (`METADATA_SERVER_DETECTION=none`), emulator variables, `R2_*`/`AWS_*`/`SENTRY_*`/`VERCEL*` variables, and any import of `lib/firebase/*` or `lib/env` |
| Network allow-list for the process | `firestore.googleapis.com`, `oauth2.googleapis.com`, `cloudresourcemanager.googleapis.com`. Nothing else; no DNS for other names |

**Limitations to record honestly:**
- **Firestore IAM has no collection- or field-level scope.** `datastore.viewer` can read **every document in the database**, including registrations and attendee data. The 5-path allow-list and the server-side masks are **code controls, not permission boundaries**. This is the main residual risk; it is reduced by the short window, the single operator, the reviewed code and (optionally) Data Access audit logs (D6).
- **The permission check is incomplete by nature.** `testIamPermissions` reports only the permissions it is asked about, so it can't prove the absence of, say, `iam.serviceAccountKeys.create` unless that permission is included in the request. The owner must also review the service account's role bindings in the console (G-6).
- **One permission list (O-4, resolved).** The two lists that once disagreed are now one pure policy, `extraction/production/productionAccessPolicy.ts`:
  - required `datastore.entities.get` / `list`;
  - the exact allowed set from check (2) above;
  - the permissions tested, including key-creation and token-signing ones;
  - the host list;
  - a single verdict, `evaluateGrantedPermissions`.

  `firestoreProductionAdapter.ts`, `firestoreAuthContract.ts`, `firestoreRestClient.ts` and `identityEvidence.ts` all use it (source-verified).

### 4.2 R2: design B, three temporary credentials (decided: D4 = B, W7-a)

**Decision:** **D4 = B** (W7-a, 2026-11-24): locally signed Cloudflare R2 temporary credentials.
- **Design A** (the metadata Worker, PROTOTYPE in `inventory/worker/*`) and **option D** (an Object Read token on both buckets) are **rejected**.
- Design A is **not a fallback**. The CLI accepts only `--r2-design temporary-credentials`, and the orchestrator refuses any R2 identity other than temporary credentials (`scripts/inventory-extract.ts`, `extractionOrchestrator.ts` `checkR2Identity`).

**Why three credentials:** one Cloudflare credential carries one `paths` scope for all its actions. So a single credential cannot list a whole bucket and yet HEAD only exact keys.

**Permission matrix** (`r2AccessPolicy.ts` `R2_ROLE_ACTIONS`, `R2_PERMISSION_MATRIX`; enforced offline by `r2Session.ts` and `r2S3Client.ts`):

| Credential | Bucket | Actions (exactly) | Scope (`paths`) | Entered at |
|---|---|---|---|---|
| **A** (listing) | `registerdesk-public` | `ListObjectsV2` | none: the whole bucket (a key-only listing) | prompt #3 (bundle 1), after the Firestore checkpoint |
| **B** (public HEAD) | `registerdesk-public` | `HeadObject` | exactly the approved public photo keys found by the **complete** listing | prompt #4 (bundle 2), after the listing |
| **C** (private HEAD) | `registerdesk-assets` | `HeadObject` | exactly the dataset's private keys (ready assets' medium/thumbnail paths) | prompt #3 (bundle 1) |

**What the code enforces** (IMPLEMENTED · TESTED OFFLINE: `inventoryR2Credential.test.ts`, `inventoryR2S3Client.test.ts`):
- **Permissions:**
  - a permission tier (`scope`) is refused, because every tier includes GetObject;
  - never GetObject, PutObject, CopyObject, DeleteObject, multipart or administrative actions;
  - no prefixes on B or C;
  - production uses exactly `registerdesk-assets` and `registerdesk-public`, and a rehearsal never does.
- **Lifetime and budget:**
  - at most 3600 s lifetime, at least 300 s left when entered, at most 300 s clock skew, at least 30 s left before every request;
  - each credential must outlive its share of the stage (the time budget).
- **Token format:** the genuine Cloudflare format is checked offline, everything except the HMAC: the parent key id, the SHA-256-derived secret, base64 `jwt/` session token, and the claims against the declaration.
- **Request binding:** each request uses only the credential derived from its operation. There is no public HEAD before B is installed.
- **Stops:** a 401/403 from any credential stops the stage and closes all three. A refused B also closes the session.

**Still UNVERIFIED (WP-11):**
- that Cloudflare enforces each token's actions and exact paths;
- that a token without `paths` lists the whole bucket;
- the token and header size limits with thousands of exact keys;
- whether a missing key under a HEAD-only token returns 404 or 403;
- the reported `InvalidArgument: x-amz-security-token` errors;
- behaviour on expiry and parent-token revocation.

**Parent token:** a window-only parent R2 token held by the owner is used only to mint the bundles (W7-c, a minting procedure not yet approved). It never reaches the extractor; a bundle carries only the parent's key id, never its secret.

These still hold:
- **Never use the application's R2 keys** for the inventory. The older `reconciliationReader.ts` path would carry them, and they are read/write.
- **Run a negative probe on non-production first (WP-11):** for each of A, B and C, GET, PUT and DELETE must be refused, and so must any operation or bucket outside its row above.
- **Verify the bucket identity** by name against the dataset's `storage` block before any listing.

---

## 5. Preview isolation

**Facts [PRIOR, from Vercel metadata on 2026-11-18, not re-verified here]:**
- `FIREBASE_SERVICE_ACCOUNT_KEY` and every `R2_*` variable are single **Preview + Production** entries in Vercel. **Preview deployments therefore hold production Firestore admin rights and production R2 read/write.**
- Git auto-deploy builds Previews; 12 non-master branches exist on the remote.
- `R2_BUCKET_ENV` is set nowhere. Even if it were, it is a self-declared label, not a security boundary (`storageTopology.ts`, `config.ts`).
- The repository declares no separate Preview project or bucket: `.firebaserc` has only `production`, and `vercel.json` is `{}`.

**What must be separated before the production inventory (required by the accepted order in RD-STORAGE-09-NONPRODUCTION §13.1–2):**

| # | Owner action, outside this repo | Why it matters for a read-only inventory |
|---|---|---|
| P1 | Scope `FIREBASE_SERVICE_ACCOUNT_KEY` and all `R2_*` to **Production only**. Give Preview its own (or no) Firebase and R2 credentials | The inventory is a point-in-time picture. An unreviewed Preview writer with production rights can change production photo state during or after the scan, and nothing would record it |
| P2 | **Then rotate** the Firebase admin key and the app's R2 token, since earlier Preview builds may have had them | Removes credentials that may already have been exposed through Previews |
| P3 | Confirm Vercel Deployment Protection and whether anyone relies on Previews (D1) | Decides whether P1 breaks anything |
| P4 | Set `R2_BUCKET_ENV=production` on Production only | The mistake-prevention guard becomes active |
| P5 | Confirm in Cloudflare that `registerdesk-assets` has **no r2.dev subdomain and no custom domain** (G7, still UNVERIFIED) | Otherwise every key, and the inventory's own key list, is a public URL |

The inventory itself never uses Vercel or app credentials. P1–P5 make the data being inventoried trustworthy, and they stop the inventory's findings from becoming a map for an over-privileged Preview.

---

## 6. Data minimization and privacy

| Control | Status |
|---|---|
| 5-path allow-list, checked before every source call | IMPLEMENTED · TESTED OFFLINE |
| Server-side field masks | IMPLEMENTED · TESTED OFFLINE (WP-1): `mask.fieldPaths` and `select` sent on every read; a request with a different mask is refused (`firestoreRestClient.ts`; `inventoryFirestoreRest.test.ts`; local emulator run **[PRIOR]**). Enforcement by a real Google server: WP-11 (§2) |
| In-process projection to the approved fields | IMPLEMENTED · TESTED OFFLINE |
| Organizer uid → `o_` HMAC-SHA-256/96, raw uid never written (including finding ids and error `where`) | IMPLEMENTED · TESTED OFFLINE |
| Pseudonym and integrity keys: ≥32 random bytes, fresh per window, entered only in hidden prompts, never in arguments, env or files (artefacts hold only `keyId`s). **On resume (§7):** a **Firestore resume** verifies the dataset with the integrity key and compares the pseudonymization key id (a different key is refused). An **R2-only resume** from the Firestore checkpoint still requests both keys and checks them for strength and separation, and the integrity key verifies the checkpoint, but the pseudonymization key id is **not** compared | IMPLEMENTED · TESTED OFFLINE (A4 entry; K-3 offline launcher `scripts/inventory-offline.ts`). Generation, owner-only encrypted-vault custody (K-1), retention (K-2), local generation (K-4) and destruction: **RD-STORAGE-10 runbook** (2026-11-24) |
| Validator rejects emails, URLs, `x-amz-`, `signature=`, bearer tokens, PEM, `passcode`; unknown keys refused; errors carry a cause class, never a value | IMPLEMENTED · TESTED OFFLINE; the §8 holes are closed by WP-6 (`datasetSchema.ts`; `inventoryDatasetValidation.test.ts`) |
| Canary leak scan over every artefact and log line | IMPLEMENTED · TESTED OFFLINE (fakes) |

**Residual privacy exposure, to accept or reduce (D8):**
- **Raw identifiers stay in the dataset:** event slugs, event ids, gallery ids, asset ids and object keys (which embed the slug). An organizer pseudonym next to a public slug can be re-identified. Slugs of draft or taken-down events can contain event names.
- **`mediaSettings.eventLimitOverrides`** can't be narrowed server-side (unknown map keys), so other limit values are read into memory.
- **Under design D** (rejected, D4 = B), private photo bodies would have been readable by the token even though they are never requested.

**Handling the artefacts:**
- The dataset, scan reports, merged report and plan stay **outside the repository**, on the operator machine, in an owner-only folder.
- **The Firestore checkpoint** (`<output>.firestore-checkpoint.json` and `<output>.firestore-checkpoint.manifest.json`, beside the dataset output):
  - **What it is:** signed with the integrity key (HMAC, WP-9), and **incomplete by design**: R2 is `not_started` and there is no storage block. Its manifest says `mode: "firestore-checkpoint"` and `complete: false`.
  - **The importer refuses it** as "no storage metadata" (`datasetImporter.ts`; source-verified, not yet exercised by a test).
  - **Retention block:** like every published manifest, its manifest carries the D10 retention block (`maxDays: 30`, a `deleteBy` date). Deletion is not automated.
  - **Purpose:** it is the only input for rerunning the R2 stage (§7).
  - **Lifecycle (owner-approved, 2026-11-25):**
    1. It is published in Cloud Shell as soon as the Firestore stage is complete and before any R2 operation, whenever Firestore ran in that invocation. An R2-only resume publishes none. The CLI prints its integrity tag; record it in the run log.
    2. If the R2 stage fails, or publishes an incomplete dataset that needs another attempt, **keep the checkpoint** for the rerun.
    3. When the dataset is transferred (E7), transfer the checkpoint and its manifest with it to the owner's secure, private operator folder.
    4. Verify the transferred checkpoint and manifest by **comparing tags**: the integrity tag stored in the checkpoint and in its manifest must equal the tag recorded in the run log at publication.
       - This comparison detects a wrong or substituted file. It is **not** a full HMAC verification: no step of this transfer procedure recomputes the HMAC, and there is no dedicated checkpoint-verification tool.
       - The **full HMAC verification** with the integrity key happens only when the extraction CLI reads the checkpoint with `--resume` (and refuses it if it fails).
    5. Keep the transferred checkpoint under D10, for at most 30 days.
    6. Delete the Cloud Shell copies only after the transfer is verified **and** it is confirmed that no further Cloud Shell rerun is needed. Never delete the only usable checkpoint while an R2 rerun may still be required.
    7. If another R2 attempt becomes necessary, restore the checkpoint to Cloud Shell and rerun the R2 stage with fresh R2 credentials and a fresh listing (§7).
    8. Delete every retained copy by the D10 deadline.
- **The public HEAD key list** (`<output>.public-head-keys.json`) is written beside the dataset output after a complete R2 listing that found at least one approved public key, so credential B can be minted for exactly those keys.
  - It holds object keys only (no credential), with the same sensitivity as the dataset, and is handled like the dataset.
  - **The extraction CLI** (`scripts/inventory-extract.ts`, through `removeStalePublicHeadKeyList`) removes a previous list at the start of the next R2 stage. It is **not** deleted automatically after the run.
- They are never uploaded to chat, tickets or the repository.
- Delete them per the retention decision (D10), **including the Firestore checkpoint (lifecycle above) and the public HEAD key list** (at most 30 days; the key list earlier, once credential B has been minted, if preferred).
- Destroy the pseudonym key after the last extraction run of the window. Pseudonyms are then non-reversible for anyone.
- Keep the integrity key (owner-only encrypted vault, K-1) until every artefact signed with it is deleted, then destroy it (K-2; RD-STORAGE-10 §9).

---

## 7. Extraction sequence and resume strategy

| Step | Where | Action | Stop condition |
|---|---|---|---|
| E0 | Owner | Complete §10 prerequisites and the go/no-go checklist (§11), all signed off | Any item open → no-go |
| E1 | Owner, GCP console | Grant the time-bound `datastore.viewer` and `serviceAccountTokenCreator`; confirm no keys exist on the service account | |
| E2 | Cloud Shell | Run the identity verification only (§4.1 checks 1–3) and record the result | Any mismatch → stop with **zero document reads** |
| E3 | Cloud Shell | **Canary:** `maxGalleriesPerRun = 1`. Validate the dataset, run the leak scan, then the owner reviews the sanitized output | Validation failure, any tripwire, any unexpected field → stop |
| E4 | Cloud Shell | **Full Firestore extraction**, resuming from the gallery cursor until `exhausted`. Each resume re-runs E2 and re-checks project, database, `keyId` and principal | Per-event error → see §9 |
| E5 | Cloud Shell (same CLI run, after E4) | **R2 metadata stage, design B** (§3, §4.2), in this order: (1) the signed Firestore checkpoint is published in Cloud Shell and kept while an R2 rerun may still be needed (§6 lifecycle); (2) **bundle 1** (A and C) at prompt #3, verified and budgeted before any R2 call; (3) **every listing with A only** (the approved per-event prefixes and one key-only listing of the whole public bucket), with no HEAD; (4) the **strict gate** (§3): any incompleteness stops here, without B; (5) **only if the complete listing found at least one approved public key**, `<output>.public-head-keys.json` is written, and its key count and SHA-256 printed; (6) **bundle 2** (B) at prompt #4, verified against exactly those keys (skipped, like step 5, when the listing found no approved public key); (7) **HEAD with B** (public) and **C** (private) | 401/403, a refused or expiring credential, any tripwire or Ctrl-C → the stage stops, all three credentials are closed, nothing final is published, the checkpoint stays; rerun the R2 stage (below). Recorded problems (gate, failed HEADs) → a final dataset marked incomplete, refused by the importer |
| E6 | Owner | **Teardown:** remove both IAM bindings early (do not wait for expiry), revoke Cloud Shell credentials, **revoke the window-only parent R2 token** (this invalidates A, B and C; documented by Cloudflare, to be confirmed in WP-11), clear the credential bundles from the clipboard | |
| E7 | Operator | Transfer the dataset to the operator machine. Verify its integrity (§8) against the value recorded in Cloud Shell. **Transfer the Firestore checkpoint and its manifest with it**, into the same secure, private folder, and compare their integrity tag with the run log (a tag comparison; the full HMAC check happens only on `--resume`, §6 lifecycle step 4). Delete the Cloud Shell copies only after verified transfer and once no further Cloud Shell R2 rerun is needed (§6 lifecycle) | Mismatch → discard (for the checkpoint: keep the verified Cloud Shell copy until a good transfer exists) |
| E8 | Operator | `import-inventory-dataset` into an **empty local demo- emulator**, plus the fake store loaded from the dataset objects | Importer refuses an incomplete dataset (exit 2) |
| E9 | Operator | `inventory-emulator` segmented scan (checkpointed) | |
| E10 | Operator | `merge-reconcile-reports --checkpoint` | Overlap, gap or identity mismatch → refused |
| E11 | Operator | `plan-public-backfill --dry-run` → `READY_FOR_REVIEW` or `NOT_READY` | |
| E12 | Owner | Review; apply the retention decision (including the Firestore checkpoint and the public HEAD key list); destroy the pseudonym key; destroy the integrity key once its artefacts are deleted (K-2) | |

**Resume strategy**

**Firestore:**
- Resume happens between galleries in document-id order, using `nextGalleryCursor`.
- Identity, `keyId`, project and database are re-verified on every resume (WP-2, implemented offline):
  - the identity session's `assertFresh()` runs before every Firestore run and before the R2 stage;
  - a Firestore resume must read as the identical source block (principal, project, environment, database);
  - a Firestore resume must use the same pseudonymization key id (`firestoreMetadataExtractor.ts`).
- `businessConfiguration` is read in the first run only.
- **Transient errors:** a transient per-event error is retried a bounded number of times (WP-8, §9). Only a failure that remains after the retries is recorded as non-resumable, which forces a complete re-extraction.

**R2:** not resumable mid-stage, but a failed or stopped R2 stage never needs Firestore again.
- **How to rerun:** `scripts/inventory-extract.ts … --r2-design temporary-credentials --resume <output>.firestore-checkpoint.json`. If the checkpoint was already moved off Cloud Shell, restore it there first (§6 lifecycle).
- **Keys on this path:**
  - the CLI asks for both keys and checks them for strength and separation;
  - the **integrity key verifies the checkpoint**;
  - the pseudonymization key id is **not** compared on this R2-only path. That comparison applies to a Firestore resume (above), and the R2 stage performs no pseudonymization.
- **What runs:** the R2 stage only, with **fresh credentials** (new bundles 1 and 2) and a **fresh listing**. The previous public HEAD key list is removed first, and nothing from the failed attempt is reused.
- **What is refused:**
  - resuming a final dataset, complete or incomplete;
  - overwriting an output, so give a new `--output` if the failed attempt already published a final dataset.

**Scan and merge (offline):** resumable by `scanId` and checkpoint, already implemented.

---

## 8. Validation and checkpoint authentication

**Already implemented** (revised 2026-11-25; all IMPLEMENTED · TESTED OFFLINE):
- **Strict schema v2:**
  - unknown or missing keys, formats, sensitive-value regex;
  - totals recomputed;
  - duplicate identities and keys;
  - cursor and state consistency;
  - ownership and orphan consistency.
- **Importer gate:** `exhausted`, `complete`, no `incomplete`, no `errors`.
- **Merge rules M1–M4.**
- **Authenticated integrity (WP-9; D9 = HMAC).** HMAC-SHA-256 with an **integrity key separate from the pseudonym key** covers the canonical dataset, the Firestore checkpoint, each scan checkpoint (segments record an HMAC `reportTag` instead of an unkeyed SHA-256) and each segment and merged report. Verification:
  - the importer verifies before reading (`datasetImporter.ts`);
  - `merge-reconcile-reports` verifies each segment report (`reportMerge.ts`);
  - the planner accepts only a signed merged report;
  - an extraction resume and the R2 stage verify the dataset or checkpoint first (`integrity.ts`; `inventoryIntegrity.test.ts`, `inventoryIntegrityBoundary.test.ts`).
- **Validator holes closed (WP-6):**
  - `errors[].stage`, `incomplete[].stage` and `incomplete[].resumable` are type-checked (`DATASET_STAGES`);
  - array lengths and file size are bounded (`DATASET_BOUNDS`, `checkDatasetByteLength`, `parseDatasetJson`);
  - rendition and `publicCopies` paths must match the photo-key pattern, with the slug equal to the asset's `eventSlug` (`checkPhotoKey`) (`datasetSchema.ts`; `inventoryDatasetValidation.test.ts`).
- **No silent nulling (WP-6):** `projectCopy` emits `INVALID_FIELD_VALUE` or `MISSING_REQUIRED_FIELD` instead of nulling a value silently (`firestoreMetadataExtractor.ts`).
- **Production source and storage kinds (WP-4):** source `firestore-rest`; storage `r2-temp-credentials` (§4.2) (`datasetSchema.ts`; `inventorySourceIdentity.test.ts`).

**Still required before production:**

1. **Independent completeness cross-check (WP-10), executed for real.**
   - **What it is:** read-only `count()` aggregations of `mediaGalleries` and of `mediaAssets` per status, compared with the dataset totals. This catches a truncated listing that still reports `exhausted`.
   - **Done offline:** the cross-check is implemented and tested (`countCrossCheck.ts`; `inventoryCountCrossCheck.test.ts`). The real aggregation response shape was checked against a local emulator **[PRIOR]**. A missing counter, or one that disagrees, makes the dataset incomplete.
   - **Still open:** its production counter is locked with the other production factories, so a real-project run is part of WP-11.
2. **Everything in §10 and §11 that is still open,** in particular WP-11 (non-production rehearsal) and WP-12 (review, commit and activation).

---

## 9. Failure handling and rollback

The process is read-only, so **rollback means removing the identity and destroying the artefacts**. No production data needs restoring.

| Failure | Response |
|---|---|
| Identity checks fail (wrong principal, wider permissions, wrong project or database, a key source detected) | Stop before any document read. Fix the IAM setup. Do not override |
| Permission denied mid-run | Stop. The dataset stays `in_progress`. Re-verify (E2) before resuming |
| A transient Firestore error on one event (HTTP 429/500/502/503/504, `TIMEOUT`, `UNAVAILABLE`, `DEADLINE_EXCEEDED`, `RESOURCE_EXHAUSTED`, `ABORTED`, `INTERNAL`) | **Bounded retry (WP-8)** of the per-event reads (`events`, `mediaSettings`, `mediaAssets`): 3 attempts by default, with backoff from 500 ms doubling to at most 4 s (refused above 5 attempts or 30 s); a tripwire is never retried. A recovered read gives exactly the clean result. If the retries are exhausted, the last cause and a **non-resumable** incomplete entry are recorded, as before: rerun the extraction from scratch in the same window. The global reads (`businessConfiguration`, the gallery listing) are not retried (`transientRetry.ts`; `inventoryTransientRetry.test.ts`) |
| Tripwire: unexpected path, field, URL, body or key | Abort. Keep only the sanitized logs. Investigate the source document by its id |
| Dataset fails validation or the leak scan | Do not transfer. Delete it. Fix the extractor offline |
| IAM window expires | The run fails closed. Re-grant a new window and resume (Firestore), or rerun the R2 stage from the Firestore checkpoint (§7) |
| R2 401/403, a refused or expiring R2 credential, a tripwire or Ctrl-C during the R2 stage | The stage stops and all three R2 credentials are closed. Nothing final is published; the Firestore checkpoint stays. Mint new credentials and rerun the R2 stage from the checkpoint (§7) |
| Recorded R2 problems (the strict gate, §3; HEAD failures after the bounded retries) | A final dataset is published, marked incomplete; the importer refuses it. Fix the cause (for example, clean the public bucket), then rerun the R2 stage from the checkpoint with a new `--output` |
| Suspected leak of the dataset | Delete every copy and the pseudonym key, record an incident. Production is unaffected |
| An R2 negative probe shows GET, PUT or DELETE allowed for any of A, B or C (non-production) | No-go for design B; escalate to the owner. Design A is not a fallback (W7-a) |

**Production impact:** Firestore document reads in the order of `galleries + events + settings + assets` (small at the **[PRIOR]** 5-event scale), plus R2 Class B operations (HEAD/LIST). No writes and no index creation.

---

## 10. Prerequisites for running in production

### 10.1 Implementation work packages (all must be built, reviewed and tested offline first)

| WP | Work | Blocking? |
|---|---|---|
| WP-1 | Executable **production Firestore source**: REST client for `GET document` and `:runQuery` that **always sends masks/`select`**; REST value decoder (including `timestampValue`, `referenceValue`); an exact production request allow-list; error mapping; per-call timeouts | **Yes** |
| WP-2 | **Identity acquisition and verification:** token via a pipe on **fd 3** (first planned as stdin; stdin is kept for the hidden key prompts, §4.1); tokeninfo, `testIamPermissions` and the database metadata GET feeding `evaluateKeylessAuth`; one unified permission list; re-verify on every resume (principal, project, **databaseId**, `keyId`) | **Yes** |
| WP-3 | **Production guard profile:** a network guard that allows exactly the §4.1 hosts over TLS and nothing else; an environment check compatible with Cloud Shell (today `GOOGLE_`/`CLOUDSDK_` variables are refused) | **Yes** |
| WP-4 | Schema and extractors accept a **production source and storage kind** (with an identity block: principal, project, database, R2 path) | **Yes** |
| WP-5 | **Extraction CLI:** canary and full modes; pseudonym key generation and entry (not on the command line, not in env, not on disk) and destruction; output only outside the repository. *Status 2026-11-24: implemented offline (A4 CLI; K-3 offline launcher); key generation, custody and disposal in the RD-STORAGE-10 runbook. Outstanding: D7/D10 sign-off and the WP-11 rehearsal* | **Yes** |
| WP-6 | **Validator hardening and no silent nulling** (§8 items 3–4) | **Yes** |
| WP-7 | **R2 production source** for the chosen path (D4); a stray listed key becomes an `OUTSIDE_ALLOW_LIST` finding instead of an abort; ETag quote normalization. *Status 2026-11-25: design B implemented offline (three exact-scope, time-bound credentials, §4.2; O-2; F-1/F-2; L1–L6), and the production target stays locked. **Still open:** owner acceptance, and the WP-11 Cloudflare proofs (§4.2 "Still UNVERIFIED"). WP-7 stays open until both are done* | **Yes** |
| WP-8 | Bounded retry for transient per-event Firestore errors | No |
| WP-9 | **HMAC integrity** for dataset, checkpoints and segment reports (or the lighter D9 alternative) | **Yes**, in one of the two forms |
| WP-10 | `count()` completeness cross-check | **Yes** |
| WP-11 | Non-production rehearsal: the full pipeline against a **throwaway Google project** with synthetic data, and the chosen R2 path against a non-production bucket, including the negative probes | **Yes** |
| WP-12 | **Two separate commits (D11, decided 2026-11-25):** **Commit 1, the reviewed inventory baseline:** the reviewed inventory implementation and the approved inventory documentation (RD-STORAGE-04 to RD-STORAGE-10, this plan and the relevant WP-7 files), after code review and validation. Its hash is recorded. **Production stays locked after Commit 1.** **Commit 2, production activation:** a separately reviewed and explicitly approved change to the production entry points, the `PRODUCTION_ACTIVATION` approval (`productionActivation.ts`), the Firestore production locks and the production network profile selection, with its own activation review and hash (G-3). **`approvalRef` (owner decision, 2026-11-25):** in Commit 2, `PRODUCTION_ACTIVATION.approvalRef` refers to a **separate, durable written owner-approval record** for production activation, which identifies the approved activation change and its scope. It **never contains the activation commit's own hash**; that hash is recorded separately in the run log (G-3). No such approval record exists yet: production activation is **not approved**, and `approved = false`, `approvalRef = null`. *Note: source comments in `productionActivation.ts`, `firestoreRestClient.ts` and `scripts/inventory-extract.ts` still describe "a single reviewed commit", and `productionActivation.ts` still describes `approvalRef` as "e.g. the reviewed commit". Updating them is a separate source-code task that needs its own approval* | **Yes**: production must run from reviewed, committed code |

### 10.2 Owner and infrastructure prerequisites

- **Preview separation P1–P5 done** (§5).
- **Firestore identity provisioned** as in §4.1, time-bound, with no service-account keys.
- **R2:** D4 = B decided (§4.2). The window-only parent R2 token is provisioned time-bound, and A, B and C are negative-probed on non-production (WP-11). Bundle minting needs W7-c.
- **Production index for the `mediaAssets` query confirmed** (G-10).
- **Owner decisions D1–D11 answered in writing** (§12). D4 (= B) and D11 (two WP-12 commits) are decided.

---

## 11. Go / no-go checklist

Every item must be **YES** before step E3. Any NO is a no-go.

**Code**
- [ ] G-1 WP-1 to WP-7, WP-9, WP-10 implemented, reviewed and tested offline; the full offline suite green.
- [ ] G-2 WP-11 non-production rehearsal passed end to end (Google and R2), including GET, PUT and DELETE refusal for each of the R2 credentials A, B and C.
- [ ] G-3 WP-12 (D11): Commit 1 (the reviewed inventory baseline) and Commit 2 (the separately approved production activation) both exist, and both commit hashes are recorded in the run log. `approvalRef` in Commit 2 names the separate written owner-approval record for activation, not a commit hash (§10.1 WP-12).

**Isolation**
- [ ] G-4 P1 done: Preview holds no production Firebase or R2 credentials.
- [ ] G-5 P2 done: Firebase admin key and app R2 token rotated after P1. P4 set.
- [ ] G-6 The service account has no keys; its only role is the time-bound `datastore.viewer`; the owner reviewed its bindings in the console.
- [ ] G-7 P5: `registerdesk-assets` has no r2.dev and no custom domain (owner screenshot or written statement).

**Identity at run time**
- [ ] G-8 E2 passed: tokeninfo principal, exact permission set, project `registerdesk-c91a3`, database `(default)`.
- [ ] G-9 The three R2 credentials (A, B, C) are time-bound (at most 3600 s), minted from a window-only parent token, and scoped exactly as in §4.2: A ListObjectsV2 on the public bucket only; B and C HeadObject on exact keys only. The bucket identity was verified.

**Data**
- [ ] G-10 The `mediaAssets` query index exists in production (read-only check).
- [ ] G-11 Pseudonym key and integrity key generated fresh on the custodian's own machine (K-4), held by the named custodian (D7) only in an owner-only encrypted vault (K-1), never in files, arguments or the environment (RD-STORAGE-10).
- [ ] G-12 Output folder outside the repository, owner-only access; retention date set (D10) for every artefact, including the Firestore checkpoint and the public HEAD key list.

**Execution**
- [ ] G-13 Canary (E3) output reviewed and accepted by the owner before E4.
- [ ] G-14 Teardown (E6) scheduled immediately after E5.

---

## 12. Owner decisions still needed

| # | Decision | Recommendation |
|---|---|---|
| D1 | Are Vercel Previews used, and can production credentials be removed from Preview now? | Remove them; give Preview its own project and bucket later if needed |
| D2 | Approve architecture C for production (formal sign-off; RD-STORAGE-06 §9.2) | Approve |
| D3 | Where the extractor runs: Cloud Shell, or repaired local gcloud | Cloud Shell |
| D4 | R2 path: B (temporary credentials, after a non-production proof), A (Worker after review and test deploy) or D (Object Read token, accepting GET exposure) | **Decided: B** (W7-a, 2026-11-24): three exact-scope temporary credentials (§4.2). A and D are rejected, with no fallback. The non-production proof is WP-11 |
| D5 | Is the public bucket in scope for the first run, given it is reported empty and unconfigured? | Yes. The key-only whole-bucket listing checks it, and the owner checks its contents in the Cloudflare dashboard before the run (F-4 Option 4) |
| D6 | Enable Firestore Data Access audit logs for the window? (cost) | Yes, for the window only |
| D7 | Who is custodian of the pseudonym key and the integrity key? | The owner. Keys held in an owner-only encrypted vault between uses (K-1, approved 2026-11-24), entered only in hidden prompts |
| D8 | Accept raw slugs, event ids, gallery ids and asset ids (re-identification risk), or pseudonymize them too? (Pseudonymizing slugs would break the object-key checks.) | Accept for the first run, with strict artefact handling |
| D9 | Integrity: full HMAC (WP-9) or the out-of-band SHA-256 record | HMAC |
| D10 | Retention of the dataset, the Firestore checkpoint (`<output>.firestore-checkpoint.json` and its manifest), reports, plan and the public HEAD key list (`<output>.public-head-keys.json`) | Keep until the migration decision, at most 30 days, then delete (the key list may be deleted earlier, once credential B is minted) |
| D11 | WP-12 commit structure: one commit or two? | **Decided (2026-11-25): two separate commits.** Commit 1 is the reviewed inventory baseline (implementation plus RD-STORAGE-04 to -10 documentation; production stays locked). Commit 2 is the separately reviewed and explicitly approved production activation (entry points, `PRODUCTION_ACTIVATION`, the Firestore production locks, the production network profile). Each has its own hash, recorded in the run log (§10.1 WP-12, G-3). **`approvalRef`** refers to a separate, durable written owner-approval record that identifies the approved activation change and its scope, **never the activation commit's own hash**. No approval record exists yet; activation is not approved. The source comments that still say "a single reviewed commit" (and describe `approvalRef` as "e.g. the reviewed commit") are a separate, unapproved source task |

---

## Appendix A: what this audit changed

- **Created:** this document only.
- **Code:** none changed. The existing implementation does not yet meet the production requirements, but the missing work (WP-1 to WP-12) depends on decisions D2–D9. Building it ahead of those decisions would mean redoing it.
- **Tests:** the 12 existing inventory, reconciliation and planner suites were run offline: 231 of 231 pass.
- **Not accessed:** Production, Preview, Firebase, R2, Cloudflare and Vercel were neither accessed nor modified.
