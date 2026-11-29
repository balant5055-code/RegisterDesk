# RD-STORAGE-08 Phase 2C.5: Production adapter design and data minimization

**Status:** 2026-11-18; part of **RD-STORAGE Commit 1** (the reviewed inventory baseline; production still locked: every production factory refuses and `PRODUCTION_ACTIVATION.approved` is `false`).
- **Data minimization:** implemented and tested.
- **Production adapters:** DESIGN ONLY. They are **non-executable placeholders**: both factories
  always throw `AdapterNotApprovedError`, and these two adapter modules contain no network, credential or SDK
  code (tested). **Update (RD-STORAGE Commit 1):** network and credential code now exists ELSEWHERE, locked —
  `firestoreRestClient.ts`, `r2Session.ts` and `r2S3Client.ts` (RD-STORAGE-09 WP-1/WP-7); each refuses the
  production target until activation.
- No production system, Cloudflare, Vercel or Google Cloud account was accessed.

## 1. Data-minimization findings

The question for each retained field: is it needed, can a pseudonym replace it, would removing it
break anything, and what could it reveal?

| Field | Engine need | Pseudonym possible? | Removing breaks | Could reveal | Kept in final report? | Decision |
|---|---|---|---|---|---|---|
| Organizer uid (`galleries.organizerUid`, `events.uid`, `mediaSettings` id, `mediaAssets.organizerUid`) | Equality only: the asset query, the ownership cross-check and the settings lookup. Never in reports. | **Yes**: a keyed HMAC preserves equality | Queries, ownership and settings, if removed rather than replaced | It is a **personal identifier** of an organizer account | No (dataset and emulator only) | **Replaced by `o_` + HMAC-SHA-256 (96-bit) pseudonym** |
| Event id (`draftId` / `eventId`) | Asset query, ownership, override map key | Yes, but adds no privacy | Queries and overrides | Internal random id; not personal | Yes (report events) | **Kept**: needed to correlate findings for investigation |
| Event slug | Event lookup, public prefixes, key ownership | **No**: it is embedded in every object key | Object matching | Public (it is in the event's public URL) | Yes | **Kept** |
| Gallery id | Listing order and resume cursor | Would break cursor verification | Resume | Random id | No | **Kept** |
| Asset id | Record identity; a future execution needs it | Would break correlation with the live record | Execution and merge identity | Random id | Yes (inventory, plan) | **Kept** |
| Private and public object keys | Matching record ↔ object ↔ copy; a future copy needs them | **No**: they are the objects' real names | Matching and execution | Public slug + random UUID; no personal data | Yes | **Kept** (originals are never read — §5) |
| Bucket names | Identity checks (checkpoint, merge) | Not useful | Integrity checks | Infrastructure naming, not personal | Yes | **Kept** |
| ETags (recorded, private, public, confirmation `sourceEtag`) | Version equality across four sources | Possible, but a future execution needs the real value | Version and confirmation checks | A content fingerprint; not an identifier of a person | Yes | **Kept** |
| Rendition size and MIME type | Size and type policy checks | — | Planner checks | Nothing personal | Yes | **Kept** |
| `confirmedAt` | Presence of a valid time | — | Confirmation validity | Operational time | No | **Kept** (operational, not personal) |
| Object `lastModified` | **Not used** by the engine or planner | — | Nothing | Upload activity timing | — | **No longer collected** (always `null`; the validator rejects non-null) |
| Lifecycle, legacy status, moderation status; visibility; asset status | Eligibility | — | Eligibility | Not personal | Partly | **Kept** |

**Changes made** (dataset schema **v1 → v2**; v1 is refused):
1. Organizer uids become keyed pseudonyms. The extractor applies them at the first point a uid is
   read; the raw uid only addresses the source and is never recorded, including in finding ids and
   error `where` fields.
2. Object `lastModified` is not collected.
3. `limits.perCallTimeoutMs` and the source identity requirement (§3).
4. Approved-key boundary on R2 (§5).

**Verified.** The seeded world end to end:
- the exact plan is unchanged (2 confirmed, 4 copies, 2 investigation, 12 not eligible; 490,000
  bytes);
- the overridden event is still `gallery_disabled_event` (the settings were matched through the
  pseudonym);
- no raw organizer uid and no canary value appears in the dataset, the emulator, the fixture, the
  checkpoints, the segment reports, the merged report or the plan.

The two Phase 2C.4 end-to-end tests pass **unchanged**.

## 2. Final approved field list (dataset v2)

| Collection | Fields |
|---|---|
| `mediaGalleries` | id, galleryId, **organizerUid → pseudonym**, eventId, eventSlug |
| `events/{slug}` | id (slug), **uid → pseudonym**, draftId, lifecycleStatus, status, moderationStatus |
| `system/businessConfiguration` | `mediaStudio.publicGalleryEnabled` |
| `mediaSettings` | id = **organizer pseudonym**; `eventLimitOverrides.<eventId>.publicGalleryEnabled` |
| `mediaAssets` | id, assetId, **organizerUid → pseudonym**, eventId, eventSlug, status, visibility, `renditions.{medium,thumbnail}.{path,size,mimeType,etag}`, `publicCopies.{medium,thumbnail}.{path,sourceEtag,confirmedAt}` |
| R2 objects | key, size, contentType, etag (`lastModified` always null); bucket identity |
| Dataset envelope | `pseudonymization {organizerUid: 'hmac-sha256-96', keyId}` (key id = a sha-256 prefix; **the key is never stored**) |

The exclusion list is unchanged from RD-STORAGE-07 §3: contacts, approved contacts, passcodes,
invite codes, pricing, payment data, original filenames, uploader ids, originals and every other
collection.

**Pseudonym key.** It is supplied per extraction by the operator: at least 32 random bytes, held in
memory, and destroyed after the extraction. A resume must present the same key (checked against
`keyId`). The fake source alone carries a fixed, **public** test key.

## 3. Production Firestore adapter design (PROPOSED — NON-EXECUTABLE)

File: `extraction/production/firestoreProductionAdapter.ts`. Pure functions plus a factory that
always throws.

**Configuration:** `projectId` (explicit, a real project, never inferred); `databaseId` (explicit,
`(default)` today); `approvedPrincipal` (exactly
`rd-inventory-extractor@<project>.iam.gserviceaccount.com`).

**`validateProductionFirestoreConfig` refuses:**
- `FIREBASE_SERVICE_ACCOUNT_KEY` (application credentials);
- `GOOGLE_APPLICATION_CREDENTIALS` (key files);
- any emulator host variable;
- `R2_*`, `AWS_*`, `SENTRY_*`, `VERCEL*`.

It **requires `METADATA_SERVER_DETECTION=none`**, so there is no metadata-server fallback. Messages
never echo values.

**No fallback to the application client.** The adapter must never import `lib/firebase/*` or
`lib/env`; the 2C.2 module guard and the static import test enforce this.

**Requests** (`buildGetDocumentRequest`, `buildRunQueryRequest`):
- only the five allow-listed paths;
- **always** with `mask.fieldPaths` / `select` set to the approved masks;
- methods are only `GET documents/{coll}/{id}` and `POST :runQuery`.

The extractor projects again regardless, because masks are a projection, not access control.

**Hosts** a future network guard may allow: `firestore.googleapis.com`,
`iamcredentials.googleapis.com`, `oauth2.googleapis.com`.

**Incomplete and unreadable records** reuse the extractor's existing behaviour: recorded as errors
(cause class only) and incompleteness, never dropped.

## 4. Keyless identity verification (PROPOSED)

**Before any read, all of these must pass:**
1. **`verifyImpersonatedAdc`**: the ADC document is `impersonated_service_account`; its
   `service_account_impersonation_url` targets **exactly** the approved principal; its source
   credential is `authorized_user` (a service-account key is refused); no delegation chain. Token
   material is never read out or echoed.
2. **`verifyTokenPrincipal`**: the token's actual principal (tokeninfo `email`) equals the approved
   principal.
3. **`verifyGrantedPermissions`** (`projects.testIamPermissions` result): it must include
   `datastore.entities.get/list` and **no** create/update/delete/import/export, IAM, `actAs` or
   token-minting permission.

The extractor also refuses any source whose `identity()` is not `verified: true` with a pinned
principal and a matching project (tested).

**IAM and authentication prerequisites still needing approval**
- The IAM Credentials API enabled.
- The service account `rd-inventory-extractor@registerdesk-c91a3.iam.gserviceaccount.com`, holding
  **`roles/datastore.viewer`** with a `request.time < …` condition.
- The owner granted **`roles/iam.serviceAccountTokenCreator` on that service account only**,
  time-bound.
- The run happens in **Cloud Shell** (no local credential), or with repaired local gcloud and
  impersonated ADC (revoked afterwards).
- Optional Firestore Data Access logs.

## 5. R2: Worker versus temporary credentials (PROPOSED — NON-EXECUTABLE; neither assumed secure)

File: `extraction/production/r2ProductionAdapter.ts`. Contracts plus factories that always throw.

**The adapter interface cannot read contents, upload, copy, delete, sign or build URLs.**
- `R2MetadataSource` has only `bucketIdentity`, `list` and `head`.
- The extractor wraps **every** source in `restrictToApprovedKeys`:
  - HEAD only keys on the photo medium/thumbnail allow-list, so **originals, certificates and
    documents are never requested**;
  - LIST only approved per-event public photo prefixes, and **never the private bucket**.
- Responses must match the metadata contract exactly; any body, URL or EXIF field trips.

**These are application controls and do not prove a Cloudflare-side restriction.**

| | A. Metadata Worker | B. Action-limited temporary credentials |
|---|---|---|
| What runs | A Worker with R2 bindings; routes `GET /v1/list` (public, approved prefixes) and `GET /v1/head` (approved keys) | A locally signed temporary credential: `ListObjectsV2` + `HeadObject`, per-event photo prefixes, TTL 60–3600 s |
| Content reads impossible? | The binding has full access. **The Worker's code is the boundary.** `head()` returns no body (documented). | **Only if** Cloudflare enforces the action list. The docs show action narrowing via local signing, but **not this exact set**: UNVERIFIED. |
| Credential on the operator | A Worker access token (Access service token): scoped to the Worker, not to R2 | The derived temporary credential; the parent token must exist briefly |
| Prefix scoping | In Worker code | Documented (`prefixes`/`objects`); whether there is a cap on the number of prefixes is UNVERIFIED |
| New infrastructure | Worker deploy, bindings, Access policy | Parent token; signing tool |
| Revocation | Delete the Worker or the Access token | TTL expiry; revoke the parent token |

**Independent verification needed before choosing**
- **Design B:**
  - in a **non-production, empty test bucket**, sign a credential with `[ListObjectsV2, HeadObject]`;
  - prove that `GetObject`, `PutObject`, `CopyObject` and `DeleteObject` are denied, that keys
    outside the prefixes are denied, and that the TTL expires;
  - record the results.
- **Design A:**
  - code review of the Worker;
  - an Access policy test (unauthenticated requests denied);
  - proof that the routes cannot return bodies (`head`/`list` only, response contract validated by
    `validateWorkerResponse`);
  - a test that the binding is limited to the two buckets.

Choose B if its verification passes; it is less infrastructure, with no long-lived code holding full
bucket access. Otherwise choose A.

## 6. Adapter conformance requirements

The shared suite is `tests/helpers/adapterConformance.ts`. The fakes pass it today; any future
adapter must pass it unchanged, run against a non-production double or sandbox, **never against
production**.

| Requirement | Firestore | R2 |
|---|---|---|
| Read-only surface (exact members; anything else trips) | ✓ | ✓ (content, sign, URL, write, copy, delete) |
| Identity verified before any call; unverified or unpinned refused | ✓ | ✓ |
| Collection / key allow-list | ✓ (other collections and other `system` documents) | ✓ (LIST and HEAD approved photo keys only; never originals or a private list) |
| Field projection (dataset has only allow-listed fields, no sensitive values) | ✓ | ✓ (metadata contract; `lastModified` null) |
| Missing objects stay absent | n/a | ✓ |
| Access denied → error (cause class) + incompleteness | ✓ | ✓ |
| Timeouts bounded and recorded | ✓ | ✓ |
| Incomplete pagination / truncation recorded | ✓ | ✓ |
| Error-message sanitization (no source text, no sensitive values) | ✓ | ✓ |

Production placeholders: both factories throw, and these two adapter modules contain no network, file,
environment or SDK code (tested). The locked network clients are described in RD-STORAGE-09.

## 7. Trust boundaries

```
 PRODUCTION SOURCE ──► RESTRICTED EXTRACTOR ──► SANITIZED DATASET ──► LOCAL EMULATOR ──► RECONCILIATION ──► AUTHENTICATED MERGE ──► OFFLINE PLANNER
 (Firestore, R2)       Cloud Shell; keyless;      v2 file: allow-listed   loopback demo-        2C.2 wrapper        checkpoint sha256          dry-run only
                       pinned principal;          fields, pseudonyms,     project; importer     (no credentials)    (no network)               (no network)
                       read-only IAM; masks;      no URLs/contacts        is the only writer
                       approved-key R2
 ◄──── PRODUCTION ACCESS (future, PROPOSED) ────►◄──────────────────────── NO PRODUCTION ACCESS, EVER ────────────────────────────────────────►
```

- **Only the extractor stage** may (in future) hold production access: a short-lived impersonated
  token and an R2 metadata credential or Worker token.
- The importer, emulator, reconciliation, merge and planner run on the operator machine with **no
  production credential**. Their guards refuse every credential variable, `.env*` files, non-loopback
  hosts, TLS and DNS, and any module that could initialise a real client (2C.2, tested in child
  processes).
- The dataset is the only artefact crossing the boundary. It is strictly validated on arrival.

## 8. Dataset retention and deletion (PROPOSED procedure)

1. **Location.**
   - Extraction output: only in Cloud Shell `$HOME/rd-inventory/<datasetId>/`.
   - Local working files (dataset, fixture, checkpoints, reports, merged report, plan): one
     operator-only folder **outside the repository**. The tools refuse in-repository paths.
2. **Transfer.** Download the single dataset file. Record its sha-256 out of band (for example in
   the change ticket), and verify it locally before import.
3. **Key.** The pseudonym key is generated per extraction (≥ 32 random bytes), kept only in memory or
   a session variable, and **discarded after the last extraction run**. The pseudonyms then cannot
   be reversed.
4. **Retention.**
   - Keep the dataset, checkpoint and segment reports only until the plan is reviewed (target: the
     same week).
   - Keep the merged report and plan as long as the migration decision requires.
   - The plan contains no personal data.
5. **Deletion.**
   - Cloud Shell: `rm -rf $HOME/rd-inventory` the same day; Cloud Shell `$HOME` otherwise persists.
   - Locally: delete the working folder and empty the recycle bin.
   - Stop the emulator by its recorded PID and delete its scratch config. The emulator holds data
     only in memory.
   - Record the deletion date with the inventory record.
6. **Never:** commit any of these files, attach them to tickets, or copy them to shared drives.

## 9. Remaining security limitations

- **Field minimization is application-enforced.** IAM grants whole-database read (RD-STORAGE-06 §3).
  Masks and the extractor's projection are code; the strict validator is the backstop.
- **Pseudonyms protect only while the key is secret and discarded.** Anyone holding the key and a
  uid can recompute a pseudonym. 96-bit truncation is ample for uniqueness at this scale.
- **ETags are content fingerprints.** They are kept because a future execution needs them; they
  identify file contents, not people.
- **The R2 approved-key boundary is code-enforced.** The Cloudflare-side restriction depends on the
  adapter chosen (§5) and is unverified.
- **The dataset is integrity-checked but not signed.** Transfer integrity relies on the out-of-band
  sha-256 (§8.2).
- **The production adapters are designs only.** Their request shapes and verifiers are tested; their
  network behaviour is not, and cannot be until approved.

## 10. Infrastructure approvals still required

1. All of RD-STORAGE-06 §10: Preview separation and credential rotation, the Cloudflare dashboard
   checks, the extractor service account with time-bound `roles/datastore.viewer`, time-bound Token
   Creator for the owner on that account only, the IAM Credentials API, and optional Data Access
   logs.
2. Implementation approval for the production Firestore adapter (§3–4), which must pass the
   conformance suite against a non-production double.
3. The R2 decision (§5), after its independent verification in a **non-production** bucket; then
   implementation approval for that adapter.
4. Approval of the retention and deletion procedure (§8) and of who holds the pseudonym key.
5. A canary extraction of one event, with an owner review of the dataset; then the full extraction;
   then same-day teardown and deletion.
