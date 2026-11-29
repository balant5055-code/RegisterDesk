# RD-STORAGE-04 Phase 2C.1: Production read-only inventory, access architecture

**Status:** design only (2026-11-18). Nothing in this document has been created, configured or run.
No external system was contacted to write it. Every infrastructure step below needs separate,
explicit approval.

**Evidence labels**
- **VERIFIED (code):** read from this repository at `0436670` plus the RD-STORAGE-04 work then uncommitted (now
  released in `bcd111c`; the inventory tooling is part of **RD-STORAGE Commit 1** (the reviewed inventory baseline; production still locked: every production factory refuses and `PRODUCTION_ACTIVATION.approved` is `false`)).
- **VERIFIED (metadata, 2026-11-18):** from the earlier read-only check of Vercel environment-variable
  names and targets. No values were read.
- **DOCUMENTED:** from the vendor's public documentation, not checked against this account.
- **UNVERIFIED:** not provable from code or docs. It needs the owner's dashboard.
- **PROPOSED:** a recommendation. Nothing exists yet.

**Recommendation classes**
- **[INV]** required before the production inventory.
- **[WRITE]** required before public writes (public-copy sync or backfill).
- **[DOMAIN]** required before public-domain activation (`R2_PUBLIC_URL`).

---

## 1. Current access architecture

### 1.1 Firebase / Firestore

| Fact | Evidence |
|---|---|
| ONE Firebase project, `registerdesk-c91a3`, is production. There is no staging project (`.firebaserc` has only the `production` alias). | VERIFIED (code) |
| Firebase Admin is initialised in `lib/firebase/admin.ts` with `cert()` from `FIREBASE_SERVICE_ACCOUNT_KEY`, which is a **base64 long-lived JSON service-account key**. In emulator mode it initialises with `projectId` only. | VERIFIED (code) |
| `lib/env.ts` throws on import unless `FIREBASE_SERVICE_ACCOUNT_KEY`, `TICKET_SECRET` and `NEXT_PUBLIC_APP_URL` are set. | VERIFIED (code) |
| The Admin SDK is **not** governed by `firestore.rules`. Rules apply to web and mobile clients only, so rules cannot make a server identity read-only. | DOCUMENTED (Firebase: "Admin SDK bypasses Security Rules"; Google's IAM page says rules are for mobile/web clients) |
| `FIREBASE_SERVICE_ACCOUNT_KEY` is ONE Vercel entry targeting **Preview + Production**, so Preview holds the production admin key. | VERIFIED (metadata) |
| Local `.env.local` points at production (Firebase, R2, live Razorpay). | VERIFIED (earlier sessions; see project memory) |
| Which service account the key belongs to, and its IAM roles. The default `firebase-adminsdk-*` account usually has broad admin roles. | UNVERIFIED |
| Whether the org policy `iam.disableServiceAccountKeyCreation` is enforced. | UNVERIFIED |
| Whether Cloud Audit Logs **Data Access** logs are enabled for Firestore. They are off by default. | UNVERIFIED |

### 1.2 What the reconciliation engine reads (VERIFIED, code trace)

| Binding | Firestore access | Notes |
|---|---|---|
| `listGalleriesPage` | `mediaGalleries` query: `orderBy(__name__)`, `limit ≤ 500`, `startAfter` | single-field index |
| `readEvent` / `getEventBySlug` | get `events/{slug}` | the in-memory "back-fills" are never written back |
| `galleryEnabled` / `resolveMediaConfig` | get `system/businessConfiguration` (cached 60 s) and get `mediaSettings/{organizerUid}` | |
| `authoritativeEligible` / `resolvePublicEvent` | the same two document families as above | no storage call, no signing |
| `listAssetsPage` | `mediaAssets` query: `organizerUid ==`, `eventId ==`, `status ==`, `orderBy(__name__)`, `limit`, `startAfter` | composite index `mediaAssets(organizerUid, eventId, status)` |

- **Writes:** none on any path. No Firebase Auth call is made, and no Google API other than Firestore is used.
- **Organizer ownership:** comes from `events.uid` and the gallery's `organizerUid`. No separate organizer collection is read.
- **Gallery eligibility:**
  - Global: `system/businessConfiguration.mediaStudio.publicGalleryEnabled` (default `true`).
  - Per-event: `mediaSettings/{uid}.eventLimitOverrides[eventId]`.
  - **There is no plan-level layer.** It was removed in RD-LEGACY-01; stored `tierLimits` are not read. The `gallery_disabled_global` finding covers the global switch only. (A stale "global → plan → event" comment remains at `publicGalleryService.ts:93`.)
- **Import-time side effects:**
  - `lib/env` requires its three variables.
  - The Admin app is constructed, which makes no network call.
  - **Sentry initialises if `SENTRY_DSN` is set.**
  - `lib/events/lifecycle.ts` pulls in the outbox, notification and audit modules. They are imported but never called.

### 1.3 Cloudflare R2

| Fact | Evidence |
|---|---|
| ONE `S3Client` and ONE credential pair (`R2_ACCESS_KEY_ID` / `R2_SECRET_ACCESS_KEY`) serve both the private bucket (`R2_BUCKET`) and the public bucket (`R2_PUBLIC_BUCKET`). A second client is used only for presigning. | VERIFIED (code) |
| The engine issues only **ListObjectsV2** and **HeadObject**, against both buckets. It issues no GetObject and creates no presigned URL. | VERIFIED (code) |
| The private bucket `registerdesk-assets` holds every asset type: photos, certificates, registration documents, attendee photos, reports and branding. | VERIFIED (code, `paths.ts`) |
| The public bucket `registerdesk-public` exists and is empty, with r2.dev off and no domain. | Owner-reported earlier, otherwise UNVERIFIED |
| The `R2_*` variables are single Vercel entries targeting **Preview + Production**, and `R2_PUBLIC_URL` does not exist. Preview reads and writes the production bucket. | VERIFIED (metadata) |
| The current token's permission level (Object vs Admin, read/write) and bucket scope. The app uploads and deletes, so it is at least Object Read & Write. | UNVERIFIED |
| Public access on `registerdesk-assets` (r2.dev subdomain or custom domain). | UNVERIFIED (open since the R2 exposure check) |
| `R2_BUCKET_ENV` / `R2_PUBLIC_BUCKET_ENV` vs `VERCEL_ENV` guards exist in code. They are a **mistake-prevention guard, not a security boundary**, because any code holding the credential can bypass them. | VERIFIED (code) |

### 1.4 Existing tooling

- **`scripts/reconcile-public-media.ts`** is emulator-only by construction. Its preflight refuses:
  - any R2 credential or public bucket;
  - `GOOGLE_APPLICATION_CREDENTIALS`;
  - a non-`demo-` project;
  - a non-loopback emulator host;
  - `VERCEL_ENV` of preview or production.

  **It has no production mode, and one must not be added to it.**
- **`scripts/plan-public-backfill.ts`** is offline and works unchanged on a production report.

---

## 2. Firestore read-only permission matrix

**Required reads** (exactly what the engine touches):

| Resource | Operation | Needed for |
|---|---|---|
| `mediaGalleries` | list (paged by document id) | event enumeration |
| `events/{slug}` | get | ownership, lifecycle, moderation |
| `system/businessConfiguration` | get | global gallery switch |
| `mediaSettings/{organizerUid}` | get | per-event gallery override |
| `mediaAssets` | query (organizerUid, eventId, status) | photo and rendition metadata, confirmations |

**Must not hold:** document create/update/delete, transactions that write, import/export, index
admin, or rules deploy. No job or queue creation is possible through Firestore without a write.

**How each control can or cannot enforce this:**

| Control | Enforces read-only? | Granularity | Notes |
|---|---|---|---|
| Application code (the reader binds read functions only) | No, it is behaviour only | n/a | Useful, but not a boundary |
| `firestore.rules` | **No, for any Admin SDK or service-account identity** (rules are bypassed) | per path | Only applies to client-SDK identities |
| IAM `roles/datastore.viewer` | **Yes** (DOCUMENTED: `datastore.entities.get/list`, no create/update/delete, no `databases.export`) | **whole database**: no documented per-collection IAM condition | Reads ALL collections, including registrations, payments and PII |
| IAM condition on the binding | **Time-bound** (DOCUMENTED example `request.time < timestamp(...)`) | database / time | Lets the grant **expire automatically** after the scan window |

**PROPOSED identity [INV]:**
- A dedicated service account `rd-inventory-extractor@registerdesk-c91a3.iam.gserviceaccount.com` (the name RD-STORAGE-06
  to RD-STORAGE-09 and the code use; an earlier draft called it `rd-inventory-reader` — see RD-STORAGE-09 §1.4).
- Its only role is `roles/datastore.viewer`, bound with an expiry condition covering the scan window (for example 24 h).
- No Firebase Admin roles, no `iam.serviceAccountTokenCreator` on other accounts, no Storage or Secret Manager roles.

**Credential delivery:**
- **Preferred:** short-lived impersonation tokens, with no key file.
  - This needs ADC that supports impersonation (`gcloud auth application-default login --impersonate-service-account …`) and a switch of the inventory wrapper from `cert()` to `applicationDefault()`.
  - gcloud is broken on this machine (no Python), so this is **UNVERIFIED in practice**.
- **Fallback:** create a key for the scan window, keep it outside the repository, and **delete it immediately after**. Key creation may be blocked by org policy (UNVERIFIED).

**Residual risk (accepted or mitigated, not eliminated):** the reader can read the **entire**
database, including attendee PII. Mitigations:
- the expiring binding;
- a single operator on a single machine;
- reports carry no PII (the inventory holds ids, keys, states and sizes only);
- Data Access audit logs reviewed after the scan.

A stricter collection-scoped alternative would be a client-SDK identity (custom token with an
`inventoryReader` claim plus rules allowing `get/list` on the five paths). It needs a rules change,
custom-token minting by an admin, and a re-binding of the engine. It is **not recommended now**:
costly, and it adds a new privileged minting path.

---

## 3. Cloudflare R2 read-only permission matrix

| Operation | Private `registerdesk-assets` | Public `registerdesk-public` | Needed? |
|---|---|---|---|
| ListObjectsV2 | yes | yes | **Yes** |
| HeadObject | yes | yes | **Yes** |
| GetObject (body) | n/a | n/a | No, but **cannot be excluded** (see below) |
| Put / Copy / multipart / Delete | n/a | n/a | **Must be denied** |
| ListBuckets, bucket config, CORS, lifecycle, public access, custom domains | n/a | n/a | **Must be denied** (the engine never calls them) |

**Cloudflare token options (DOCUMENTED):**
- **Admin Read & Write:** bucket create/delete/config plus object R/W. **Never** for inventory.
- **Admin Read only:** list buckets, view config, read and list objects. **Not needed.** It exposes bucket configuration and is not bucket-scoped.
- **Object Read & Write:** object R/W, bucket-scoped. **Not** for inventory.
- **Object Read only:** read and list objects in **specific buckets**, S3 API only. **This is the minimum.**

**Limits (DOCUMENTED or UNVERIFIED):**
- **Prefix scoping:** not documented. Treat it as unavailable, so the token covers whole buckets.
- **Object Read includes GetObject.** HEAD and LIST cannot be separated from downloading content, so the inventory identity **can download any private object** (certificates, registration documents, attendee photos). Mitigations:
  - a short lifetime;
  - the code issues no GetObject (enforced by a client-side command allow-list, §7);
  - the token is revoked right after the scan.
- **Expiry:** Account API tokens support a preset expiration date (DOCUMENTED); set it. Client IP filtering for R2 tokens is **UNVERIFIED** (not on the R2 tokens page). "Temporary credentials" exist (DOCUMENTED, separate page); evaluate them as the preferred short-lived option.
- **Credential derivation:** the S3 Access Key ID is the token `id`, and the Secret is the SHA-256 of the token value (DOCUMENTED). The report must record neither, only a hash fingerprint of the key id.

**PROPOSED identity [INV]:** one Account API token `rd-inventory-readonly`:
- **Object Read only**;
- scoped to **exactly** `registerdesk-assets` and `registerdesk-public`;
- expiring at the end of the scan window.

The current code uses ONE credential pair for both buckets, so a single token scoped to both
buckets is required (two tokens would need code changes).

---

## 4. Preview / Production isolation gaps

| # | Gap | Evidence | Severity |
|---|---|---|---|
| G1 | Preview holds the **production Firestore admin key**: any Preview deployment of any branch can read and write production data | VERIFIED (metadata) | Critical, pre-existing |
| G2 | Preview holds the **production R2 read/write credentials**: any Preview deployment can upload, overwrite or delete production objects, and will be able to write the public bucket once it is configured | VERIFIED (metadata) | Critical, pre-existing |
| G3 | One private bucket holds every asset class, so any read token reads everything | VERIFIED (code) | High |
| G4 | `.env.local` holds production credentials, so local scripts and dev servers act on production by default | VERIFIED | High |
| G5 | `R2_BUCKET_ENV` is not set anywhere; and even when set, the env guards are code-level only | VERIFIED | Medium |
| G6 | The current R2 token's scope (Admin? all buckets?) is unknown | UNVERIFIED | Unknown |
| G7 | The public-access state of `registerdesk-assets` is unknown | UNVERIFIED | Critical if enabled |
| G8 | The admin service account's roles are unknown; its key is long-lived and stored in Vercel plus a local file | UNVERIFIED | High |
| G9 | Whether any Vercel **Development** target carries production secrets | UNVERIFIED | Medium |

Because only one Firebase project exists, a true Firebase separation for Preview needs either a
**second Firebase project** or **no Firebase credentials in Preview at all**.

---

## 5. Proposed credential and bucket separation (PROPOSED)

| # | Change | Class |
|---|---|---|
| S1 | Owner check: `registerdesk-assets` → Settings → Public access shows r2.dev **disabled** and **no** custom domain (closes G7) | **[INV]** |
| S2 | Owner check: the current production token's permission level and bucket scope (closes G6), recorded in this document | **[INV]** |
| S3 | Create the inventory-only identities from §2 and §3 (expiring, read-only), used from one operator machine, outside the repository | **[INV]** |
| S4 | Create Preview buckets `registerdesk-preview-assets` (and, if Preview needs public copies, `registerdesk-preview-public`) plus a Preview token, **Object Read & Write scoped to those buckets only** | **[WRITE]** |
| S5 | Production token, **Object Read & Write scoped to `registerdesk-assets` and `registerdesk-public` only**, never Admin; created fresh, then the old shared token is **revoked** (it has been exposed to every Preview build) | **[WRITE]** |
| S6 | Firebase for Preview: either (a) a separate Firebase project for Preview, or (b) remove `FIREBASE_SERVICE_ACCOUNT_KEY` from Preview, so Preview deployments fail closed at boot | **[WRITE]** (Preview could otherwise write false `publicCopies` confirmations into production) |
| S7 | Rotate the production Firebase admin key after S6; review that service account's roles (G8) | **[WRITE]** |
| S8 | Set `R2_BUCKET_ENV` per environment (mistake guard only, never relied on as a boundary) | **[WRITE]** |
| S9 | Separate production public-delivery hardening: custom domain on `registerdesk-public` only, WAF/hotlink rules, cache purge path; never a domain on `registerdesk-assets` | **[DOMAIN]** |
| S10 | Move local development off production (`.env.local` → a non-production project or the emulator) | Recommended; not gated |

No production credential is ever copied into Preview. Existing private originals are untouched by
every step: there is no move, copy or re-key of private objects.

---

## 6. Required Vercel environment changes (PROPOSED, none performed)

Every changed variable becomes a **separate entry per target**. Today each is one
"Preview + Production" entry.

| Variable | Production | Preview | Class |
|---|---|---|---|
| `R2_ACCOUNT_ID` | same account | same account | [WRITE] |
| `R2_BUCKET` | `registerdesk-assets` | `registerdesk-preview-assets` | [WRITE] |
| `R2_ACCESS_KEY_ID` / `R2_SECRET_ACCESS_KEY` | new production token (S5) | preview token (S4) | [WRITE] |
| `R2_BUCKET_ENV` | `production` | `preview` | [WRITE] |
| `R2_PUBLIC_BUCKET` | `registerdesk-public` | `registerdesk-preview-public`, or unset | [WRITE] |
| `R2_PUBLIC_BUCKET_ENV` | `production` | `preview`, or unset | [WRITE] |
| `FIREBASE_SERVICE_ACCOUNT_KEY` | rotated production key (S7) | removed, or a separate Preview-project key (S6) | [WRITE] |
| `NEXT_PUBLIC_FIREBASE_*` | unchanged | the Preview project's values if S6(a) | [WRITE] |
| `R2_PUBLIC_URL` | public bucket custom domain, set **last** | unset (or the preview-public domain) | **[DOMAIN]** |

The inventory needs **no** Vercel change: it runs locally with its own identities.

---

## 7. Production inventory execution design (PROPOSED; not implemented in this phase)

### 7.1 Do not reuse the emulator CLI as-is

`reconcile-public-media.ts` deliberately refuses real credentials. Adding a production branch to it
would weaken a proven guard. A **separate read-only wrapper** is required, built in a later phase
with its own approval (implemented as `scripts/inventory-extract.ts`, locked; the earlier working name was
`scripts/inventory-production-photos.ts`). It reuses
`reconcilePublicMedia` and the existing reader functions unchanged.

### 7.2 Wrapper preflight (refuse with exit 2 unless every check passes)

**Arguments**
- `--read-only` and `--env-file <path>` are both REQUIRED.
- The env file must lie **outside the repository** and must not be named `.env.local`, `.env.emulator` or `.env`.

**Environment allow-list.** The env file may contain only:
- the inventory service-account credential;
- `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`;
- the two bucket names.

Any other variable — `RAZORPAY_*`, `CASHFREE_*`, SES, WhatsApp, `CRON_SECRET`, `SENTRY_DSN`, `R2_PUBLIC_URL`, `VERCEL_ENV` or any emulator host — is refused. This prevents an accidental `.env.local` copy.

**Identity pins**, each matched against an operator-supplied flag:
- the credential's `client_email` must equal `--expect-service-account` (only the email is parsed, never printed beyond the email);
- the project must equal `--expect-project registerdesk-c91a3`;
- the bucket names must equal `--expect-private-bucket` and `--expect-public-bucket`.

**Placeholders.** `TICKET_SECRET` and `NEXT_PUBLIC_APP_URL` are set to process-local **non-secret placeholders** (never the real values) only to satisfy `lib/env`. `SENTRY_DSN` is forced empty.

**Public bucket addressing.** The wrapper must pass the public bucket to the reader **explicitly**, not by faking `R2_PUBLIC_BUCKET_ENV` to match `development`. This is an open design point (§9 Q4).

### 7.3 Runtime guards (defence in depth, not the boundary)

- **S3 command allow-list:** a client middleware rejects every command except `ListObjectsV2Command` and `HeadObjectCommand` before signing.
- **Presigner tripwire:** loading or calling the presigner aborts the run.
- **Firestore:** IAM is the boundary. The wrapper also aborts if the process calls any write method, via a guard on `Firestore.prototype` batch, transaction and set/update/delete.
- **Network allow-list check** (asserted in a dry rehearsal): only `firestore.googleapis.com`, `oauth2.googleapis.com` and `<account>.r2.cloudflarestorage.com`.

### 7.4 Procedure

1. **Rehearsal:** run the wrapper against the emulator plus `FakeStorageProvider` (no external access) to confirm the preflight, the guards and the report shape.
2. **Pre-scan verification** (§8, items 1–7).
3. **Canary:** `--event <one known slug>`, with default limits. Review the report and planner output.
4. **Full scan:** all events, with limits raised explicitly (`--max-events`, `--budget-ms`) and recorded in the report. If one run cannot finish, use resume cursors; see §9 Q5 (the planner takes ONE report).
5. **Plan:** run `plan-public-backfill.ts --dry-run` offline on the report, producing the JSON and Markdown migration inventory.
6. **Teardown, same day:**
   - revoke the R2 token;
   - delete the SA key, or let the IAM binding expire and disable the SA;
   - review the logs (§8 item 9).

### 7.5 Report contents and handling

The report already records:
- `kind`, `schemaVersion` and `scanId`;
- `scannedAt` and the limits;
- `environment` (projectId, buckets, emulator host = null);
- the inspection states, `completed`, `incomplete` and the inventory.

The wrapper adds:
- `scanIdentity` (SA email, and a SHA-256 fingerprint of the R2 key id);
- the wrapper version;
- the operator-supplied scan label.

**Never** recorded: keys, secrets, tokens, signed URLs or attendee PII. The inventory holds ids, object keys, states, sizes, MIME types and ETags.

Output is written atomically (temp file plus rename) to an operator folder outside the repository, never committed.

### 7.6 Interrupted scans

- The engine already marks budget, timeout and error stops as `completed: false` with `incomplete[]`, and the planner then labels the plan **INCOMPLETE — NOT READY FOR MIGRATION**.
- On SIGINT or SIGTERM, the wrapper writes the partial report with `completed: false`, then exits non-zero.
- A resumed run gets a NEW `scanId`, records `resumedFrom`, and is never merged silently.

---

## 8. Security verification checklist (before ANY production scan)

| # | Check | Method | Expected |
|---|---|---|---|
| 1 | SA roles | Console IAM page, or Policy Troubleshooter for the inventory SA | only `roles/datastore.viewer`, with an expiry condition |
| 2 | SA cannot write | `projects.testIamPermissions` **as the SA** for `datastore.entities.create/update/delete` and `datastore.databases.export` | an empty permission set. Touches no data. |
| 3 | R2 token scope | Dashboard → R2 → Manage API tokens | Object Read only; exactly the two buckets; expiry set |
| 4 | R2 token cannot write | Negative probe, **only with explicit approval**: `PutObject` of a 0-byte key `_inventory-probe/<uuid>` to the **empty public bucket** | `AccessDenied`. If it succeeds: stop, revoke, owner deletes the probe object. (Behaviour of `DeleteObject` on a missing key is UNVERIFIED, so it is not used as a probe.) |
| 5 | R2 token cannot see other buckets | `ListObjectsV2` on any third bucket | `AccessDenied` |
| 6 | Preview cannot reach production (after S4/S6) | From a Preview deployment, HEAD a known production key, and Firestore boot | denied / no credential |
| 7 | Not `.env.local` | Wrapper preflight (§7.2): allow-list, path rule, identity pins | refuses a copy of `.env.local` |
| 8 | Runtime guards | Rehearsal (§7.4 step 1) with a test that asserts a Put/Delete/GetObject or presign attempt aborts | abort |
| 9 | Audit after the scan | Enable Firestore **Data Access** audit logs (DATA_READ + DATA_WRITE) for the scan window. After the scan, filter by the inventory SA: zero DATA_WRITE entries. Admin Activity logs show the IAM grant, expiry and key deletion. | no writes by the SA |
| 10 | R2 audit | Cloudflare audit logs show token create and revoke. Per-request R2 access logs: **UNVERIFIED** availability. | token lifecycle visible |
| 11 | Report hygiene | Scan the report for `https?://`, `X-Amz`, key-id patterns and `@` emails other than the SA email | none |

---

## 9. Risks and unresolved questions

**Risks**
- R1: The R2 read token can download any private object (GetObject is inseparable from read). Mitigated only by expiry, code guards and revocation.
- R2: The Firestore reader can read all collections, including PII. There is no documented collection-level IAM, so this is mitigated by expiry, a single operator and audit logs.
- R3: The long-lived key fallback may leak. Mitigation: delete it right after the scan; prefer impersonation.
- R4: G1 and G2 exist **today**, independent of this work: Preview deployments hold production write access.
- R5: The scan load on production Firestore and R2 is bounded by the engine limits, but the real volume is unknown. No numbers are invented.
- R6: Sentry or other import-time side effects if the env allow-list is bypassed.

**Unresolved questions (owner)**
- Q1: Is Preview used at all? If not, S6(b) (remove Firebase and R2 credentials from Preview) is the cheapest fix for G1 and G2.
- Q2: The results of S1 and S2 (public access on `registerdesk-assets`; current token scope).
- Q3: Can service-account keys be created (org policy), and can gcloud be repaired for impersonation?
- Q4: How the wrapper addresses the public bucket for inspection without abusing `R2_PUBLIC_BUCKET_ENV`. Proposed: explicit reader configuration.
- Q5: A full production scan may exceed one run. Either raise the limits for a single run, or add a report-merge step (new code, separate approval).
- Q6: Is enabling Firestore Data Access logs acceptable (cost and volume) for the scan window?
- Q7: Are R2 temporary credentials preferable to an expiring token?

---

## 10. Step-by-step infrastructure plan (each step needs separate approval)

| Step | Action | Who | Class |
|---|---|---|---|
| 1 | S1 and S2: owner dashboard checks; record the results here | Owner | [INV] |
| 2 | Answer Q1–Q7 | Owner | [INV] |
| 3 | Implement and test the read-only wrapper (§7): code only, emulator and fake rehearsal | Claude | [INV] |
| 4 | Enable Firestore Data Access logs for the window | Owner | [INV] |
| 5 | Create the inventory SA plus the expiring `datastore.viewer` binding; credential via impersonation or a temporary key | Owner | [INV] |
| 6 | Create the expiring R2 Object Read only token scoped to the two buckets | Owner | [INV] |
| 7 | Verification checklist items 1–5, 7, 8, 11 | Owner + Claude | [INV] |
| 8 | Canary scan, then full scan, then offline plan | Operator | [INV] |
| 9 | Teardown: revoke the token, delete the key or disable the SA, review the logs (checklist 9–10) | Owner | [INV] |
| 10 | Preview R2 buckets and token (S4); Preview Firebase (S6); new production token, revoke the old one (S5); rotate the Firebase key (S7); `R2_BUCKET_ENV` (S8); Vercel per-target entries (§6); checklist item 6 | Owner | [WRITE] |
| 11 | Public delivery hardening and the custom domain on `registerdesk-public` only; `R2_PUBLIC_URL` last | Owner | [DOMAIN] |
