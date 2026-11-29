# RD-STORAGE-05 Phase 2C.2: Isolated read-only inventory wrapper (emulator only)

> **EMULATOR-ONLY. NOT APPROVED FOR PRODUCTION USE.** This wrapper has no production mode, no flag that
> enables one, and no way to load production credentials. It reads the Firestore **emulator**
> (loopback, `demo-` project) and a **fake** in-memory R2 loaded from a metadata fixture. Running it
> against production needs a separate, approved phase (see §10 and
> `RD-STORAGE-04-PRODUCTION-INVENTORY.md`).

Status: implemented and tested 2026-11-18; part of **RD-STORAGE Commit 1** (the inventory baseline — production stays
locked). Nothing in production was accessed.

**Updated in RD-STORAGE Commit 1** (these supersede older wording below):
- **Integrity is HMAC-SHA-256**, not a plain SHA-256: datasets, checkpoints, segment and merged reports and the import
  marker are signed with the integrity key, which each tool receives **in memory** from `scripts/inventory-offline.ts`
  (hidden prompt → private IPC channel; RD-STORAGE-10). Running `inventory-emulator.ts`, `merge-reconcile-reports.ts`
  or `plan-public-backfill.ts` directly refuses: there is no key channel.
- **Dedicated emulator project only:** imports, resets and scans accept only `demo-rdinv-<name>` and always refuse
  `demo-registerdesk` (the shared development emulator, whose `events` / `mediaAssets` / … are real dev data). The
  test-only reset deletes only the five inventory collections, one document at a time.
- **Provenance and freshness:** the import writes a signed **import marker** (dataset id, extraction time, the
  dataset's own tag, the fixture's SHA-256, a digest of every imported document). A scan refuses a missing / forged
  marker, a replaced fixture, any document changed after the import, and a dataset older than **30 days**. Reports
  carry `environment.datasetProvenance`; a merge refuses mixed or stale datasets; a plan is `NOT_READY` when its
  dataset is older than **7 days**.
- **Outputs:** every report, plan, merged report and fixture is judged by its real location (symlinks and Windows
  junctions resolved), never inside the repository or a worktree, never a `.env` / credential name, and created
  exclusively (never overwritten).
- **Node.js 22.15 or later** is required (the module guard needs `module.registerHooks`; older Node is refused).

---

## 1. Wrapper architecture

```
scripts/inventory-emulator.ts        CLI: argument + environment refusal → arm guards → run segments
  └─ features/media-studio/inventory/
       inventoryGuards.ts            env refusal, module/file guard, network guard, tripwire proxy (node built-ins only)
       emulatorFirestore.ts          read-only Firestore EMULATOR REST client (GET document, POST :runQuery)
       memoryObjectStore.ts          fake R2: fixture-loaded metadata, LIST + HEAD only
       isolatedInventoryReader.ts    the ReconcileReader handed to the engine (DI boundary)
       inventoryScan.ts              segments, checkpoints, resume verification
       reportMerge.ts                offline merge of segment reports (pure)
  └─ features/media-studio/reconciliation/publicMediaReconciliation.ts   the UNCHANGED-in-spirit engine
scripts/merge-reconcile-reports.ts   offline merge CLI (no network at all)
scripts/plan-public-backfill.ts      Phase 2B.2 planner (unchanged) consumes the merged report
```

**Flow:** start, or resume and verify the checkpoint. Then each segment runs the engine over one
slice of the gallery listing and writes `<scanId>.sNNN.report.json` atomically, followed by the
checkpoint. Once the listing is covered, the offline merge produces one report, and the offline
planner turns that into the dry-run plan.

**Engine changes (additive; default behaviour unchanged, all 45 earlier engine tests pass):**
- `budgetCheck: 'between-events'` (opt-in). The time budget then stops a scan only between events,
  so no event is ever half-inspected by a budget stop. The wrapper always uses it.
- A budget stop before an event now records `resumeGalleryCursor`: the gallery of the last started
  event, or the scan's start cursor.
- `report.coverage = { startGalleryCursor, nextGalleryCursor, listingExhausted }` for all-events
  scans. `nextGalleryCursor` is the earliest boundary (a budget stop, the event limit, or a listing
  failure).

## 2. Dependency-injection boundary

The engine receives exactly one `ReconcileReader`. `createIsolatedInventoryReader` builds it from two
injected dependencies and pure helpers only:

| Dependency | What it can do |
|---|---|
| `EmulatorFirestore` | `getDocument(collection, id)` and `queryPage({collection, equals, startAfterId, limit})`. Collections are limited to `events`, `mediaGalleries`, `mediaAssets`, `mediaSettings` and `system`. |
| `MemoryObjectStore` | `head(side, key)` and `list(side, prefix, cursor, limit)` over fixture metadata |
| Pure helpers | `deriveLifecycleStatus`, `isPubliclyViewable`, `resolveBusinessConfig`, `mergeMediaLayers`, key/prefix validators |

**Eligibility parity with the production reader:**
- **Event:** reads `events/{slug}` and back-fills `lifecycleStatus` with `deriveLifecycleStatus`.
- **Gallery switch:** `system/businessConfiguration.mediaStudio` resolved over code defaults, merged
  with the `mediaSettings/{uid}.eventLimitOverrides[eventId]` override (no plan layer).
- **Cross-check:** recomputed exactly as `resolvePublicEvent` does it.

**One deliberate difference, always toward "indeterminate":** a failed configuration or settings read
**throws**. The engine then reports eligibility as `unknown` instead of falling back to defaults.

**Never imported** (static-graph test plus runtime guard):
- `lib/env`, `lib/firebase/*`, `lib/monitoring/*`;
- the storage provider, service and index;
- the production `reconciliationReader`, every repository, `public-gallery`;
- `resolveMediaConfig` / `businessConfigService`, `lib/events/lifecycle` / `publicEventAccess`;
- `firebase-admin` and every Google, AWS or Sentry package.

The test walks the runtime import graph of both CLIs. **No external package is reachable, only
`node:` built-ins.**

## 3. Environment allow-list

The wrapper reads **no** environment file and no configuration from the environment. Its whole
configuration is the command line:

| Flag | Rule |
|---|---|
| `--emulator` | required |
| `--firestore-emulator-host` | required; `127.0.0.1:<port>`, `localhost:<port>` or `[::1]:<port>` only |
| `--project` | required; `demo-…` only |
| `--storage fake` | required (no other value) |
| `--storage-fixture <file>` | required; strict schema (§5) |
| `--out-dir` (start) / `--resume <checkpoint>` | exactly one; both must be **outside the repository** |
| limits | `--max-events --page-size --max-assets --max-public-pages --timeout-ms --budget-ms --max-findings --max-inventory` (start only) |
| `--max-segments` | segments to run in this invocation (default 1) |

**Tolerated in the process environment, and only when consistent:**
- `FIRESTORE_EMULATOR_HOST` equal to the flag;
- `GCLOUD_PROJECT` / `GOOGLE_CLOUD_PROJECT` / `FIREBASE_PROJECT_ID` equal to the demo project;
- loopback `*_EMULATOR_HOST` values;
- `VERCEL_ENV=development`.

## 4. Explicitly prohibited environment variables

The wrapper refuses with exit 2 **before any module or connection** when any of these is set. Values
are never echoed.

- **Production or Preview:** `VERCEL_ENV=production` or `preview`, and any other `VERCEL_*` variable.
- **Every application variable** (all of `.env.example`, checked by a test that keeps the list in
  sync). For example `TICKET_SECRET`, `NEXT_PUBLIC_FIREBASE_*`, `NEXT_PUBLIC_APP_URL`, `ADMIN_UIDS`,
  `CRON_SECRET`, Razorpay, SES, Meta and Resend variables. This is how a loaded **`.env.local`** is
  detected.
- **Credentials:** `FIREBASE_SERVICE_ACCOUNT_KEY`, `GOOGLE_APPLICATION_CREDENTIALS`, all `GOOGLE_*`,
  `CLOUDSDK_*`, `GCP_*`, `FIREBASE_*` (other than loopback emulator hosts), and any variable whose
  name contains SECRET, PRIVATE_KEY, ACCESS_KEY, PASSWORD, CREDENTIAL, SERVICE_ACCOUNT, API_KEY or
  ends in `_TOKEN`.
- **Real storage and endpoints:** `R2_*` (including `R2_PUBLIC_URL`, `R2_PUBLIC_BUCKET*`,
  `R2_BUCKET_ENV`), `AWS_*`, `CLOUDFLARE_*`, `CF_*`, `NEXT_PUBLIC_R2*`.
- **Monitoring:** `SENTRY_*`, `NEXT_PUBLIC_SENTRY*`.
- **Flags:** `--env-file` and any argument that names a `.env*` file.

## 5. Read-only operation surface

| Layer | Exposed | Not exposed (a tripwire if touched) |
|---|---|---|
| Firestore client | GET `…/documents/{allowed collection}/{id}`, POST `…/documents:runQuery` (EQUAL filters, `__name__` order, start-after, limit ≤ 500) | commit, batchWrite, PATCH, DELETE, beginTransaction, listen, collection listing, any other collection or project; checked by `assertAllowedFirestoreRequest` **before** sending |
| Fake R2 | `head`, `list` | upload, put, copy, overwrite, delete, signed or public URL. These do not exist; the reader proxy throws on any undeclared member. |
| Reader | the 11 `ReconcileReader` read methods | any other member read, assignment, deletion or redefinition throws `TRIPWIRE` |
| Fixture | `key, size, mimeType, etag, updatedAt` per object | unknown fields (URLs, endpoints, credentials), unsafe keys, duplicate keys, identical buckets |

**Process-level guards** (armed before anything else is loaded):

1. **Module and file guard**, three layers:
   - `Module._resolveFilename`, checking the request **and** the resolved path;
   - `module.registerHooks` for native ESM;
   - an **fs read guard** that refuses to *read the bytes* of forbidden packages, application
     modules and `.env*` files. jiti, which loads the TypeScript, resolves some modules with its own
     resolver, so read-level refusal is what makes the guard complete.
2. **Network guard.** Only plain HTTP to the one emulator `host:port` is allowed. It refuses:
   - `fetch` to any other URL;
   - `net`/`http` connections to non-loopback hosts or other ports;
   - all TLS / `https`;
   - DNS except `localhost`;
   - socket paths.

The merge CLI arms the same guards with **no** allowed host.

No signed or public URL can be generated: no signing code is reachable, the presigner is blocked,
and `ObjectMetadata` carries keys only.

## 6. Emulator test procedure

**Automated** (no Java needed). The tests use a loopback stand-in for the emulator's REST API:

```
npx vitest run features/media-studio/tests/inventoryWrapper.test.ts features/media-studio/tests/inventoryIsolation.test.ts
```

`inventoryIsolation.test.ts` runs everything in **child processes**. It:
- runs a probe that deliberately attempts:
  - Firebase Admin `initializeApp` by `require` and `import()`;
  - Google auth / ADC, `gcp-metadata`;
  - `S3Client` by `require` and `import()`, the presigner, `@sentry/node`;
  - `lib/env`, `lib/firebase/admin`, Sentry, the R2 provider, the production reader;
  - a dummy `.env.local` read;
  - Cloudflare / R2 / Firestore / OAuth / Vercel / metadata-server fetches, raw sockets, TLS, `https`
    and DNS.

  **All are BLOCKED; the control fetch to the emulator port succeeds;**
- runs 17 CLI refusal cases;
- runs start, interrupt, resume, merge and plan under an independent outer `--require` tripwire. It
  checks that the stand-in received only document GETs and `:runQuery`.

**Manual run against the real emulator** (Firestore only, its own port; never the Storage emulator):

```
# config in a scratch dir: { "emulators": { "firestore": { "host": "127.0.0.1", "port": 18086 }, "ui": { "enabled": false }, "singleProjectMode": true } }
firebase emulators:start --only firestore --project demo-rdinv-local --config <scratch>/firebase.json
# import the signed dataset first (writes the documents AND the signed import marker; asks for the integrity key):
JITI_TSCONFIG_PATHS="$PWD/tsconfig.json" node node_modules/jiti/lib/jiti-cli.mjs scripts/inventory-offline.ts import \
  --emulator --firestore-emulator-host 127.0.0.1:18086 --project demo-rdinv-local --dataset <dataset.json> --fixture-out <scratch>/fixture.json
# run from a CLEAN shell (env -i PATH SystemRoot TEMP TMP USERPROFILE APPDATA LOCALAPPDATA):
JITI_TSCONFIG_PATHS="$PWD/tsconfig.json" node node_modules/jiti/lib/jiti-cli.mjs scripts/inventory-offline.ts scan \
  --emulator --firestore-emulator-host 127.0.0.1:18086 --project demo-rdinv-local \
  --storage fake --storage-fixture <scratch>/fixture.json --out-dir <scratch>/out --max-events 3 --page-size 2
```

Stop the emulator with `taskkill /T /F /PID <the recorded PID>`, never by name.

The **verified run (2026-11-18)** had 7 events and 8 galleries (one event with two galleries).
- Segments: 3+3+1, state `covered`.
- Merge: COMPLETE, 7 events, 28 inventory entries.
- Plan: `DRY-RUN PLAN ONLY — NO WRITES AUTHORIZED`, READY_FOR_REVIEW.
  - copy 3 / confirm 1 / excluded 8 / confirmed 16;
  - 460,000 known bytes.
- The emulator held 30 documents before and after the scan.

## 7. Resume / checkpoint procedure

```
# continue an interrupted scan — identity flags must be restated and must MATCH the checkpoint
… scripts/inventory-offline.ts scan --emulator --firestore-emulator-host 127.0.0.1:18086 --project demo-rdinv-local \
  --storage fake --storage-fixture <fixture.json> --resume <out>/<scanId>.checkpoint.json --max-segments 10
```

**Scan identity**
- The scan id `inv_<time36>_<hex8>` is stable across resumes.
- Segments are `<scanId>.s001`, `.s002`, …

**Checkpoint state** (`<scanId>.checkpoint.json`)
- Identity: mode, emulator host, project, buckets, **fixture sha256**, and the verified **source-dataset provenance**
  (from the signed import marker; a resume refuses if it changed).
- Report schema, limits.
- Per-segment start and next cursors, events inspected, completed flag, incomplete reasons, report
  file and its **HMAC-SHA-256 integrity tag**.
- Inspected event ids, the next cursor, and the state.

**States**
- `in_progress`: there is more to scan.
- `covered`: the gallery listing was walked to its end. **Not "complete":** per-event limits may
  remain.
- `stalled`: no progress is possible with these limits.
- `unresumable`.

**Resume is refused** when:
- the checkpoint is from another project, emulator host, bucket or fixture;
- the checkpoint or report schema version differs;
- the limits were changed (limits are not accepted on resume);
- a segment is out of order or doesn't continue from the previous one;
- a segment report is **missing or altered**;
- a report belongs to another scan;
- the event list disagrees with the reports, which are re-derived and never trusted;
- the scan is already finished.

**No duplicates.** Events inspected by earlier segments are skipped, including their other
galleries. A repeat is an integrity error.

**Interruption.** A segment report is written before its checkpoint, both atomically (temp file plus
rename). An interruption at any point leaves a consistent checkpoint, and the interrupted window is
simply re-run.

## 8. Report merge procedure

```
… scripts/inventory-offline.ts merge --offline --checkpoint <out>/<scanId>.checkpoint.json --output <merged.json>
… scripts/inventory-offline.ts merge --offline --input a.report.json --input b.report.json --output <merged.json>
… scripts/inventory-offline.ts plan --dry-run --input <merged.json> --output <plan.json>
```

**Input checks**
- Only schema-1 reconciliation reports with `coverage` are accepted.
- Environment (project, deployment env, emulator host, buckets, inspection states) and limits must
  be identical.
- Every input must verify (HMAC, exact signed form); with `--checkpoint`, each must be the report the checkpoint
  recorded.
- Every input must carry the SAME, fresh (≤ 30 days) source-dataset provenance.

**Refused**
- Overlapping windows.
- Any event or inventory entry present in two inputs, whether identical (**duplicate**) or different
  (**conflict**).
- The same storage key claimed by two assets.

**Completeness**
- The **only** incompleteness a merge resolves is a window boundary ("more galleries after cursor
  X"), and only when another input starts at exactly X. Resolved boundaries are listed in
  `merge.resolvedBoundaries`.
- Everything else is preserved: asset caps, listing truncation, inventory cap, unreadable records,
  every finding and every error.
- A missing first window, a gap, or an unfinished listing keeps the report **incomplete**. The
  planner then labels the plan `INCOMPLETE — NOT READY FOR MIGRATION`.

**Totals.** Counts and `merge.totals` (entries, medium/thumbnail, known private-source bytes, unknown
sizes) are recomputed from the merged records. Nothing is estimated or invented.

**Planner compatibility.** Output keeps reconciliation **schema version 1**. The extra `coverage` and
`merge` fields are ignored by the 2B.2 planner, which accepts the merged report unchanged (tested).
**No schema version change.**

**Exit codes**
- **Merge:** 0 complete · 1 incomplete · 2 refused.
- **Wrapper:** 0 covered · 1 more to do or blocked · 2 refused · 3 tripwire.

### 8a. Phase 2C.2.1 completeness audit: corrections (2026-11-18)

**The audit found that `completed: true` could be reported over a partial inventory.** Both the
engine and the merge had gaps, demonstrated by `inventoryMergeAudit.test.ts` against the unchanged
code. All of the following are now fixed.

**Engine.** These conditions now record a *permanent* incompleteness (one with no resume cursor):
- E1: an asset-listing page failure, which previously skipped the rest of a status's records silently;
- E2: an event with no owner id or event id, whose records were never listed;
- E3: a gallery with no event id, which was previously skipped silently;
- E4: a failed public listing, now treated like a truncated one;
- E5: an unreadable event record, gallery setting or public gate in all-events scans, as single-event
  scans already did;
- E6: a ready photo missing a medium or thumbnail rendition. It previously had no inventory entry; it
  is now recorded as an invalid key, which the planner treats as investigation.

**Merge.**
- **M1:** every input must be a segment `<scanId>.sNNN` of one scan. Duplicate numbers are refused.
  Numbering that disagrees with the cursor chain is refused. Missing numbers mean "segment N is
  missing" and keep the report incomplete.
- **M2:** `environment.storageIdentity` (the fixture sha256) must match.
- **M3:** each input's coverage record must be internally consistent, otherwise it is refused:
  - the scope start equals the coverage start;
  - `completed` equals "no incompleteness";
  - an exhausted listing has no next cursor and no boundary;
  - a non-exhausted listing can never claim completion;
  - every boundary entry equals `coverage.nextGalleryCursor`. The engine now normalizes boundary
    entries to the effective resume cursor.
- **M4:** single-event reports are refused, because they are not inventories.

**"Completed" means coverage, not health.** Every record that should be examined was examined, or
its non-examination is recorded. Per-object indeterminate results (access denied, missing bucket,
timeouts) keep the scan "complete" but stay in errors, findings and entry states. They are summed,
never downgraded, and the planner labels the plan NOT READY.

**Residual limitation.** A *fully consistent* forgery of the report JSON (editing cursors, boundary
entries, scope and segment numbers together) cannot be detected by `mergeReconcileReports` alone.
Integrity comes from the HMAC-SHA-256 tags (RD-STORAGE Commit 1 / P2.3 A3): every report and the checkpoint are
signed with the integrity key, and the merge verifies each before merging. A forgery would need that key.

## 9. Security assumptions and limitations

- **These guards are defence in depth for an emulator-only tool, not a production security
  boundary.**
  - The process guards work by patching Node built-ins inside the same process. Code running in
    that process could undo them.
  - What actually stops this tool reaching production is that it **has no credentials and no
    production endpoint**:
    - it refuses every credential variable;
    - its Firestore client accepts only a loopback host and a dedicated `demo-rdinv-…` project;
    - its storage is in-memory;
    - it reaches no SDK that could use ambient credentials.
- **The module and file guard depends on Node internals.** It relies on `Module._resolveFilename`,
  `module.registerHooks` (Node ≥ 22.15; this machine runs 22.16) and jiti reading sources through
  `fs.readFileSync`. A future jiti or Node version could change that. The child-process probe test
  would then fail loudly, not silently.
- **The emulator's admin bypass.** `Authorization: Bearer owner` is the emulator's local-tooling
  bypass. It is meaningless to production, and the client cannot address production anyway.
- **What the fake R2 does and doesn't check.** It models metadata (size, MIME type, ETag) only. It
  cannot reveal provider behaviour that only a real R2 shows: ETag formats for multipart objects,
  consistency, throttling.
- **Unit tests use a stand-in, not the real emulator.** The stand-in implements the REST subset the
  client uses. REST compatibility with the real emulator was verified manually (§6), not in CI.
- **One divergence from production resolvers.** Eligibility parity relies on the same pure helpers
  as production. The only divergence is fail-closed reads.
- **Merge granularity.** Merges are per scan chain. Merging reports produced with different limits
  or fixtures is refused by design.

## 10. Still requiring independent approval before ANY production scan

None of this exists, and **this wrapper must not be adapted to production without a new, approved
phase.**

1. All [INV] items of `RD-STORAGE-04-PRODUCTION-INVENTORY.md`:
   - the owner dashboard checks (public access on `registerdesk-assets`, current token scope);
   - the expiring `roles/datastore.viewer` service account;
   - the expiring Object Read-only R2 token scoped to the two buckets;
   - Firestore Data Access audit logs;
   - the verification checklist (`testIamPermissions`, token scope, approved negative probes).
2. A **separate production reader design.** It would need Firestore over authenticated HTTPS and
   real R2 HEAD/LIST under a read-only identity, which this emulator wrapper deliberately cannot do,
   and its own threat model and review.
3. Production-specific guards:
   - identity pinning (service-account email, token-id fingerprint);
   - an S3 command allow-list middleware (ListObjectsV2 and HeadObject only);
   - an approved network allow-list (Firestore, OAuth, the R2 account endpoint).
4. A canary single-event run, then the full run, then same-day teardown. Each needs the owner's
   go-ahead.
