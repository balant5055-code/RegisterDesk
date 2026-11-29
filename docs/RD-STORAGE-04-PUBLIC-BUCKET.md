# RD-STORAGE-04 — Private / Public R2 buckets (Phases 1–2A: routing, guards, public-copy lifecycle)

Status: **Phases 1, 1.1, 1.2 and 2A implemented — application code only. Public delivery is NOT
active.** No object has been copied, no bucket setting or environment variable has changed,
and the gallery still serves every image as a signed URL from the private bucket. Every
public-copy step is a no-op until `R2_PUBLIC_BUCKET` is configured (§3c).

An **offline / emulator-only reconciler** and a **dry-run backfill planner** exist (RD-STORAGE Commit 1, §3d). There
is **no** repair, copy, delete or execution tooling, and nothing in it reads production data or the real buckets.

## 1. Bucket responsibilities

| Bucket | Env | Role |
|---|---|---|
| `registerdesk-assets` | `R2_BUCKET` | **Private.** The source of truth for every object: originals, display renditions, certificates, registration documents, attendee and certificate photos, reports, templates, branding, badges. It **never** gets a public domain and r2.dev stays disabled. Every existing storage operation keeps using it, unchanged. |
| `registerdesk-public` | `R2_PUBLIC_BUCKET` | **Public.** Holds only COPIES of allow-listed objects, under the same key. Optional. There is no "upload to public": bytes reach it only through `copyToPublic` from an object already in the private bucket. |

Code: `features/platform-storage/utils/storageTopology.ts` (rules, pure),
`providers/cloudflare-r2/config.ts` (env boundary), `providers/cloudflare-r2/CloudflareR2Provider.ts`
(routing), `services/StorageService.ts` (policy above any provider).

One S3 client addresses both buckets. Each command names its `Bucket` explicitly, and both buckets
share the account endpoint. **The R2 API token used by the deployment must therefore have Object
Read & Write on both buckets.** Separate credentials are not needed and are not implemented.

## 2. Approved public objects (the allow-list)

`features/platform-storage/utils/publicObjects.ts`: **one file decides "may this be public?"** for
copy, delete, existence checks and URL generation.

| Category | Rendition | Exact key shape |
|---|---|---|
| Event photo | `medium` | `events/{slug}/photos/medium/{uuid}.{jpg\|png\|webp\|avif}` |
| Event photo | `thumbnail` | `events/{slug}/photos/thumbnail/{uuid}.{jpg\|png\|webp\|avif}` |

- The patterns are derived from the real key builder (`paths.ts typeSegment`, slug rules) and the
  real MIME policy (`validation.ts allowedMimeTypes` → `extensionForMime`), so they cannot drift
  from where keys are written.
- `{uuid}` is the lower-case `crypto.randomUUID()` that `generateObjectId` mints.
- **Everything else is refused (default private):**
  - originals (`photos/original`);
  - certificates and templates;
  - registration documents;
  - attendee photos, certificate photos and the temporary certificate photos;
  - reports;
  - finisher badges;
  - branding overlays;
  - banners and marketing assets;
  - `system/…`;
  - any category added in future.
- The validator also refuses:
  - traversal, absolute keys, backslashes, `//` and control characters;
  - nesting or extra path segments;
  - non-UUID ids;
  - any extension outside the four above (`.jpeg`, `.svg`, double extensions);
  - query strings;
  - dotted slugs;
  - non-string input.
- **Adding a category is a deliberate act.** Add a rule in `PUBLIC_OBJECT_RULES`. The tests then
  force its default visibility to be PUBLIC and its keys to round-trip through `buildObjectKey`.

**Not yet approved** (they stay private and signed until someone decides otherwise):
- finisher badges, which name a participant and their result;
- branding overlays, which only the organizer interface reads;
- banners and marketing assets, which nothing writes today.

## 3. Bucket safety rules (all fail closed)

- `R2_PUBLIC_BUCKET` must differ from `R2_BUCKET` (case-insensitive), or public storage is off.
- Missing or invalid public configuration means public storage is off, and the app behaves
  **exactly** as before.
- `publicUrl(key)` returns a URL only when the public bucket is **servable** *and* the key is
  allow-listed. It used to return `${R2_PUBLIC_URL}/${key}` for any safe key, which would have
  made `R2_PUBLIC_URL` a domain for the private bucket.
- `R2_PUBLIC_URL` must be an `https` origin with no credentials, query or fragment.
  - It must never be the private S3 endpoint `*.r2.cloudflarestorage.com`.
  - It must never be an `r2.dev` URL on a production deployment.
- **Two switches:**
  - **writable** means copies may be written. It needs the bucket and a matching environment
    declaration.
  - **servable** means URLs may be handed out. It needs writable *and* a valid `R2_PUBLIC_URL`.

  This allows the bucket to be filled before any visitor is pointed at it.
- Private signed URLs are unchanged. They still sign against `R2_BUCKET` at the account endpoint.
- Public copies get `Cache-Control: public, max-age=3600` (`PUBLIC_BUCKET_CACHE_CONTROL`), **not**
  `immutable` for a year, so making a photo private isn't defeated by caches.

## 3a. Phase 1.1 corrections (independent security review)

- **F3, copy source verification.** `verifyPublicCopySource` (`publicObjects.ts`) runs in
  `copyToPublic` before anything is written. The private source's HEAD must report:
  - an **allowed** image type for the key's rendition, with no missing or generic type
    (`application/octet-stream`) and none of SVG, GIF, HTML or HEIC;
  - a type whose canonical extension **equals the key's extension**;
  - a positive size **at or below** the rendition ceiling (medium 10 MB, thumbnail 2 MB);
  - an ETag.

  Anything else is refused and nothing reaches the public bucket. The copy carries the
  *verified* type.
- **F4, copy race protection.**
  - The copy is conditional: `CopySourceIfMatch` is set to the verified ETag. If the source is
    replaced after verification, the copy fails with `CONFLICT` (HTTP 412). If it was deleted,
    it fails with `NOT_FOUND`.
  - If the copy reports an ETag different from the verified one, the public copy is removed
    (public bucket only) and `CONFLICT` is thrown.
- **F6, image hosts.** `next.config.ts` (next/image `remotePatterns`) and
  `lib/events/galleryLimits.ts` trust the R2 host **only** when public storage is fully valid for
  this deployment (`validatedPublicMediaHost`). A bare `R2_PUBLIC_URL` is no longer trusted.
  - The next/image path is narrowed from `/**` to `/events/*/photos/{medium,thumbnail}/*`.
  - `next.config.ts` keeps a self-contained copy of the rule, because Next limits `next.config.ts`
    module resolution to CommonJS. `tests/unit/publicStorageHosts.test.ts` proves the copy matches
    the storage module across a 19-case environment matrix.
  - `NEXT_PUBLIC_R2_PUBLIC_HOST` (browser) is accepted only as a valid bare hostname that isn't
    the private endpoint, and is ignored on the server when the server's own storage config is
    present.
- **F7, diagnostics.**
  - `storageDiagnostics()` reports private storage as `ok`, `missing_credentials` or
    `env_mismatch`, and public storage as `not_configured`, `invalid_topology`, `env_undeclared`,
    `env_mismatch`, `url_invalid` or `ready`.
  - `missingR2Vars()` lists only missing *credential* variables; an environment mismatch is never
    reported as "missing".
  - Reports contain variable names, bucket names and reason codes only. They never include
    credentials or the account id.
- **Error translation.** A missing bucket (`NoSuchBucket`) is now checked *before* the generic
  404. It used to read as "object not found", so `exists` returned false and `delete` "succeeded"
  against a bucket that didn't exist.

**Required on the future public domain** (Cloudflare Transform Rule or response-header rule on
the `registerdesk-public` custom domain): `X-Content-Type-Options: nosniff`. Browsers must never
reinterpret a public object as anything other than its declared image type.

## 3b. Phase 1.2: verified public-copy confirmation (F2)

**A public URL is never returned merely because a key is allow-listed.** It also needs evidence,
on the canonical `mediaAssets/{assetId}` record, that the rendition's public copy exists and was
verified for the rendition's **current** source version.

**Metadata** (no new collection, no duplicate record):
- `renditions.{r}.etag`: the private object's ETag. The upload completion already reads every
  rendition's metadata, so it records this at no extra cost.
- `publicCopies.{medium|thumbnail} = { path, sourceEtag, confirmedAt }`: written only by
  `confirmPublicCopy`. That is a transaction that re-reads the asset and refuses unless it is
  still `ready` and `PUBLIC`, the rendition still has `path`, and its recorded `etag` equals
  `sourceEtag`.

**Valid** (`isPublicCopyConfirmed`, pure; any error means not confirmed) when:
- the asset is `ready` and `PUBLIC`;
- the rendition is `medium` or `thumbnail` and has a recorded `etag`;
- the confirmation's `path` and `sourceEtag` equal the rendition's current `path` and `etag`;
- `confirmedAt` is present.

An old confirmation therefore cannot authorise a different object or a newer version.

**URL decision:** `resolveAssetRenditionUrl`, used by the organizer routes, and the public gallery
both ask for a public URL only when the copy is confirmed. The storage layer then still requires an
allow-listed key and a servable topology. Anything short of all of that gets the private signed URL,
as before. Records written before this change have no `etag`, so they can never be confirmed (fail
closed).

**Publish and unpublish ordering** (`services/publicCopyService.ts`, called only through
`publicCopyLifecycle.ts`, §3c):
- **Publish:** a conditional copy pinned to the *recorded* version (`expectedEtag`, and
  `CopySourceIfMatch`), then confirmation. A failed or refused verification writes nothing and
  clears any stale confirmation. A failed confirmation write leaves an unconfirmed copy, which is
  never served.
- **Unpublish:** invalidate the confirmation first, then remove the object.

**Invalidation coverage**

| Event | Handled |
|---|---|
| Re-completion or new source version | `registerAsset` rewrites the record (`tx.set`), so `publicCopies` is dropped |
| Visibility change away from PUBLIC, single or bulk | `setAssetVisibility` clears `publicCopies` in the same write; the bulk job uses the same function |
| Asset deleted, single or bulk | `markAssetDeleted` clears it in the same write; purge deletes the record |
| Unpublish or public copy removed through the app | `unpublishAssetRendition` invalidates first |
| Failed or refused verification | `publishAssetRendition` invalidates and writes no confirmation |
| Source changed through the app | a new completion means a new record and no confirmation; a stale `expectedEtag` refuses the copy |

**Gaps left by Phase 1.2:**
1. **Gallery disabled, event taken down or event no longer eligible.** Closed by Phase 2A (§3c),
   which enqueues event-wide revocation on these events. (The public gallery already produced no
   URL, because `resolvePublicEvent` gates every public path first.)
2. **Source object changed outside the app** (a re-upload to the same key during the 15-minute
   upload window, or manual bucket edits). URL resolution compares against the *recorded*
   version and does not re-read the bucket.
   - The public copy still holds the *verified* bytes, so nothing unverified is served.
   - But the record can disagree with the bucket. **Still open:** nothing re-reads the REAL buckets
     to detect this. The offline reconciler (§3d) finds such disagreements only in a sanitized copy
     inspected locally; reading production is the locked, separately approved activation step.
3. **Public copy deleted outside the app.** The confirmation would still point at a missing object
   (a broken image, not an exposure). **Still open** for the same reason.

## 3c. Phase 2A: public-copy lifecycle integration

Everything below is a **no-op while public storage is not writable** (`publicWritesEnabled()`).
Event-level hooks don't even load their module unless `R2_PUBLIC_BUCKET` is set. With today's
configuration, behaviour is exactly as before.

**Lifecycle map after integration** (`features/media-studio/services/publicCopyLifecycle.ts` is the
one connection point):

| Path | Hook | What happens |
|---|---|---|
| Upload completion | `uploads/complete` → `publishEligibleAssetCopies(asset)` | Ready, PUBLIC, eligible-event photo: each allow-listed rendition gets a verified conditional copy, then confirmation. Never fails the upload. |
| Visibility, single | asset `PATCH` → `syncAssetPublicCopies(updated)` | To PUBLIC: publish. Away from PUBLIC: invalidate, then remove, then record failures. |
| Visibility, bulk | `bulkAssetJob` visibility item → `syncAssetPublicCopies` | Same. |
| Delete, single, bulk and reclamation | `markAssetDeleted` clears the confirmation; `removeObjects` also removes the public copy | A failed public removal is **counted**, so the record is kept and the **existing reclamation sweep** retries it. |
| Lifecycle leaves the public set | `applyLifecycleTransition` post-commit, using `!canExposePublicEvent(newStatus)` | Enqueues the event-wide revocation job (`reason: lifecycle`). |
| Takedown | `applyModeration` (`taken_down`, events only); the only takedown writer | Enqueues revocation (`reason: takedown`). |
| Gallery off for an event | overrides `PATCH`, using the **effective** `resolveMediaConfig(...).publicGalleryEnabled` | Enqueues revocation (`reason: gallery_disabled`). Covers clearing an override when the inherited value is `false`. |
| Event deletion | deletion manifest step `public-storage` (before the private `storage` step) | Sweeps the public bucket's `events/{slug}/photos/{medium,thumbnail}/` prefixes from the **bucket listing** (no reliance on records) and enqueues revocation for confirmations on surviving records. Resumable and repeated by the manifest. |

**Event-wide revocation job** (`jobs/publicCopyRevokeJob.ts`): a `lib/jobs` Job in the existing
`mediaJobs` queue (`kind: public_copy_revoke`), driven by the existing `runMediaMaintenance`.
- **Deduplicated:** an active job for the event is reused; a finished one gets a fresh id.
- **Per photo:** invalidate, then remove, then record failures.
- **If public storage is not writable when it runs:** it fails loudly instead of claiming a cleanup.
- **Can't be cancelled by the organizer:** the jobs `DELETE` route answers 404.
- **Public delivery stops immediately anyway**, through the existing `resolvePublicEvent` gate.

**Retry and idempotency**
- **Failed public removals are recorded** on the asset (`publicCleanupPending`,
  `publicCleanupPaths`; keys only).
  - `runMediaMaintenance` step 3 (`retryPendingPublicCleanups`) retries them and clears each path
    once it's removed.
  - A replayed registration keeps these fields.
- **Deletion failures** are retried by the existing reclamation sweep.
- **Every step is idempotent:** deleting an absent object succeeds, invalidating twice is harmless,
  and publishing twice rewrites the same confirmation.

**Remaining gaps** (not handled in this release; each needs a future reconciliation tool or a
product decision):
1. **Global or plan-level `publicGalleryEnabled` switched off.** Delivery stops at the gate
   immediately, but no per-event revocation is enqueued (it would be platform-wide). Confirmations
   and objects remain until they are cleaned up by a future tool.
2. **Re-eligibility** (restore, republish, gallery re-enabled, takedown lifted) does not republish
   existing photos; that needs a future backfill tool.
3. **Organizer account deletion** (`organizerDeletionManifest`) still has no media handling
   (pre-existing).
4. **Changes outside the app** (a source re-uploaded within the upload window, a public copy
   deleted manually) are not detected by anything in this release.
5. **Public storage turned off after a revocation was enqueued:** the job fails, and the public
   objects remain until public storage is reachable again.
6. **Event deletion doesn't delete `mediaAssets` records** (pre-existing). The revocation job
   invalidates their confirmations; the public objects are removed by the prefix sweep.

## 3d. Offline reconciliation and dry-run planning (RD-STORAGE Commit 1)

**What exists** (RD-STORAGE Commit 1 — see RD-STORAGE-05 and RD-STORAGE-09 for the full design):
- A **read-only reconciliation engine** (`features/media-studio/reconciliation/`) that compares photo
  records, private sources, public copies and confirmations, and reports findings.
- An **offline / emulator-only** way to run it: a sanitized, signed dataset is imported into a
  **dedicated local Firestore emulator project** (`demo-rdinv-…`, never the shared development
  emulator), scanned in signed segments, and merged (`scripts/import-inventory-dataset.ts`,
  `scripts/inventory-emulator.ts`, `scripts/merge-reconcile-reports.ts`). The scan refuses an
  emulator whose contents changed after the import, and datasets older than 30 days.
- The reconcile CLI against a local emulator (`scripts/reconcile-public-media.ts`), whose reader refuses
  anything but a dedicated loopback emulator.
- A **dry-run backfill planner** (`scripts/plan-public-backfill.ts`): it classifies what a backfill
  *would* do and labels the plan `READY_FOR_REVIEW` or `NOT_READY` (also `NOT_READY` when its dataset
  is older than 7 days). Every plan says `writesAuthorized: false`.

**What does not exist:**
- **No repair, copy, delete or execution** tooling: nothing applies a plan, publishes, unpublishes,
  confirms or invalidates anything, and no job or route runs any of this.
- **Nothing reads production.** The tools for extracting a sanitized dataset from production exist only
  in a **locked** state: every production factory refuses, `PRODUCTION_ACTIVATION` is `approved: false`
  and the extraction CLI allows no network. Activation is a separate, separately approved commit.

The gaps in §3b and §3c that say "still open" or "a future tool" therefore stay open for the **real**
buckets until production inventory is activated and a repair/execution step is separately built,
reviewed and approved.

## 4. Preview / Production isolation

**Today:** Vercel gives Preview and Production the **same** `R2_*` variables. Preview deployments
read and write the production bucket.

The deployment environment is `VERCEL_ENV` (`production` | `preview` | `development`; unset
means `development`).

| Variable | Rule |
|---|---|
| `R2_PUBLIC_BUCKET_ENV` | **Required** for the public bucket. It must equal `VERCEL_ENV`; if missing or mismatched, public storage is off (no public writes or URLs). So a Preview deployment can't use the Production public bucket, and vice versa. |
| `R2_BUCKET_ENV` | **Optional** (backward compatible). If set, it must equal `VERCEL_ENV`, or **every** storage operation is refused with `NOT_CONFIGURED`. If unset on Preview, the app logs one warning. |

## 5. Environment configuration required later

None of these is set yet. **Do not set them until enabling public delivery (§6) is separately
approved.**

| Scope | Variable | Value |
|---|---|---|
| Production | `R2_PUBLIC_BUCKET` | `registerdesk-public` |
| Production | `R2_PUBLIC_BUCKET_ENV` | `production` |
| Production | `R2_BUCKET_ENV` | `production` (once Preview has its own credentials) |
| Production | `R2_PUBLIC_URL` | The public bucket's custom domain, e.g. `https://media.registerdesk.in`. Set **last**, only after the bucket is filled and verified. |
| Preview | `R2_BUCKET`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | **Separate** preview bucket(s) and a token scoped to them |
| Preview | `R2_BUCKET_ENV` | `preview` |
| Preview | `R2_PUBLIC_BUCKET`, `R2_PUBLIC_BUCKET_ENV` | A separate preview public bucket and `preview`, or leave unset |

All of these are server-only. None uses `NEXT_PUBLIC_`.

`next.config.ts` and `lib/events/galleryLimits.ts` read only the **host** of `R2_PUBLIC_URL`. With
the public bucket enabled, that host is the public bucket's domain, which is the intended meaning.

## 6. Enabling public delivery (later phases, each separately approved)

1. **Code:**
   - **Done in this release (Phase 2A, §3c):** public copy synchronisation — copy on upload
     completion and on a switch to PUBLIC; remove on a switch away from PUBLIC, on delete, on
     cleanup, on event takedown, and when the public gallery is disabled.
   - **Built, offline only (RD-STORAGE Commit 1, §3d):** a read-only reconciler and a dry-run
     backfill planner, run against a sanitized dataset in a dedicated local emulator.
   - **Not built yet:** reading the production buckets (locked; separate activation), and any
     backfill *execution* (with a ledger) — the planner never writes.
   - **Not built yet:** the gallery lightbox switching to the `medium` rendition (it still opens
     the original); originals stay signed downloads.
2. **Infrastructure:**
   - Confirm the token reaches both buckets.
   - Give Preview its own bucket and token.
   - Attach a custom domain to `registerdesk-public` **only**.
   - Add a WAF rule allowing only `GET`/`HEAD` on
     `^/events/[^/]+/photos/(medium|thumbnail)/[0-9a-f-]{36}\.(jpg|png|webp|avif)$`.
   - Add the response header `X-Content-Type-Options: nosniff` on that domain (see §3a).
3. Set `R2_PUBLIC_BUCKET` and `R2_PUBLIC_BUCKET_ENV`, leaving `R2_PUBLIC_URL` **unset**, then
   deploy. Copies start; visitors still get signed URLs.
4. Run the backfill: dry run (the planner exists, §3d), review, then execute and verify — the
   execution step is not built yet and needs its own approval.
5. Verify through the domain:
   - an allow-listed key returns 200;
   - a deliberately fake `certificates/` key returns 404 or 403;
   - check the response headers.
6. Set `R2_PUBLIC_URL` and redeploy. Gallery pages regenerate within 60 seconds.

## 7. Rollback

- **This release (Phases 1–2A):** revert the release commit. There are no data, bucket or
  environment changes to undo: with `R2_PUBLIC_BUCKET` unset, no public-copy step has run.
- **Later phases:** unset `R2_PUBLIC_URL` and redeploy. Every image goes straight back to a signed
  URL from `registerdesk-assets`, which is never modified by any phase. To stop public writes as
  well, unset `R2_PUBLIC_BUCKET` or `R2_PUBLIC_BUCKET_ENV`.
- **Signed URLs and cached pages:** signed URLs already issued stay valid for up to an hour,
  because private objects are never touched. Cached gallery HTML regenerates within 60 seconds.
  No Firestore record stores a URL, so nothing needs rewriting.

## 8. Tests

`features/platform-storage/tests/publicStorage.test.ts`:
- the allow-list, exhaustively over every asset type;
- traversal and malformed keys;
- topology and isolation rules;
- `StorageService` policy;
- the **real** `CloudflareR2Provider` with env stubbed and `S3Client.send` intercepted, asserting
  which bucket each command targets and that private signed URLs still sign against the private
  bucket.

`features/media-studio/tests/publicCopyConfirmation.test.ts` (Phase 1.2): the URL decision, the
publish flow and repository invalidation.

`features/media-studio/tests/publicCopyLifecycle.test.ts` (Phase 2A): publishing, unpublishing and
deletion through the real routes and job strategies, and event and gallery eligibility.

`tests/unit/publicStorageHosts.test.ts` (F6): `next.config.ts` and `galleryLimits` image hosts.

`storageService.test.ts` was updated for the new rule: a PUBLIC banner or marketing logo no longer
gets an arbitrary-key public URL.
