# RD-STORAGE-06 Phase 2C.3: Least-privilege production inventory access

**Status:** investigation and architecture only (2026-11-18; historical — superseded for decisions by RD-STORAGE-09,
and part of **RD-STORAGE Commit 1** (the reviewed inventory baseline; production still locked: every production factory refuses and `PRODUCTION_ACTIVATION.approved` is `false`)). No production system, Vercel, Cloudflare or
Google Cloud account was accessed. Nothing was created, configured, exported or changed. Every
infrastructure step below needs separate, explicit approval.

**Owner decisions this phase builds on**
- Preview usage: *verify first*.
- Firestore inspection identity: *keyless preferred*.
- Data exposure: *limited*. Database-wide access is not accepted without narrower alternatives.

**Labels**
- **[REPO]** verified from the repository or the installed SDK source.
- **[DOCS]** verified from official public documentation (sources in §12).
- **[EARLIER]** verified in an earlier session of this work (Vercel API metadata, names and targets only). Not re-accessed now.
- **[INFERENCE]**
- **[UNVERIFIED]**
- **[PROPOSED]**

---

## 1. Preview usage: evidence and unresolved questions

| Finding | Label |
|---|---|
| `vercel.json` is `{}`. The repository has no Preview-specific Vercel configuration. | [REPO] |
| GitHub Actions has 5 workflows: 4 cron groups calling a single `CRON_BASE_URL` secret, plus weekly `profiling.yml`. **None deploys, targets or tests a Preview deployment.** | [REPO] |
| Application code references `VERCEL_ENV` only to **exclude** Preview from production-only behaviour. Examples: dev routes 404 only on production, SES region and SEO canonical are production-only, storage env tags. **No code or script requires Preview-specific variables.** | [REPO] |
| No documentation describes Preview URLs, Preview QA, or Preview integrations. "Preview" appears only in the RD-STORAGE-04 security documents that flag the shared credentials. | [REPO] |
| 12 non-`master` branches exist on `origin` (local tracking refs, no fetch), for example `release/*`, `feature/*`, `fix/*`. | [REPO] |
| Vercel Git auto-deploy is enabled with `productionBranch = master` and no Ignored Build Step (audit of 2026-11-17). | [EARLIER] |
| `FIREBASE_SERVICE_ACCOUNT_KEY`, every `NEXT_PUBLIC_FIREBASE_*` and every `R2_*` variable is **one entry targeting Preview + Production**, so the values are identical. | [EARLIER] |
| Pushing those branches therefore very likely created Preview deployments **running with production Firestore-admin and R2 read/write credentials**. Vercel's default Git behaviour is to build Preview deployments for non-production branches. | [INFERENCE] |
| Whether anyone *uses* Preview deployments (QA, stakeholder review, webhook testing), and whether Vercel Deployment Protection is enabled on them. | **[UNVERIFIED], owner** |

**Recommendation: keep Preview, but remove production access from it.** This is required before public
writes; see §6.

- **If the owner confirms Preview is unused:** also remove all Preview credentials, so Preview builds
  fail closed at runtime (`lib/env.ts` requires `FIREBASE_SERVICE_ACCOUNT_KEY`) [REPO]. Optionally
  disable Preview deployments in Vercel.
- **If Preview is used for QA:** give it its own Firebase project and its own R2 buckets and token
  (§6). Never production credentials.

Either way, the current state should end. Every pushed branch has been able to run with full
production credentials.

## 2. Keyless authentication assessment

| Mechanism | What it is | Fit for a local, one-time, controlled operator scan | Label |
|---|---|---|---|
| **Service-account impersonation** | The operator's own Google identity obtains short-lived tokens for a target service account. Needs `roles/iam.serviceAccountTokenCreator` (`iam.serviceAccounts.getAccessToken`) **on that service account** and the IAM Credentials API enabled. No key is downloaded. | **Best fit.** The owner already has a Google identity. | [DOCS] |
| **ADC with impersonation** | `gcloud auth application-default login --impersonate-service-account SA` writes a local ADC file of type `impersonated_service_account`. Client libraries pick it up. | Works with this repository's SDKs: `firebase-admin` 13.10.0 uses `google-auth-library` 10.7.0, which implements `impersonated_service_account`. **But the file holds the operator's refresh token**, so it must be revoked afterwards (`gcloud auth application-default revoke`). | [DOCS] + [REPO] |
| **Workload Identity Federation** | For *workloads* authenticating from an external identity provider (AWS, Azure, OIDC, SAML) through a workload identity pool and provider. | **Not suitable or needed**: there is no external identity provider and no workload. It would add an identity provider and a pool for a one-time human-run scan. | [DOCS] |
| **Cloud Shell** | A browser-based ephemeral VM, authenticated as the signed-in user, with gcloud preinstalled. **`$HOME` persists (5 GB)**, and an idle session ends after 1 h. | **Strong fit:** no local credential file, and no local gcloud (see below). Outputs must be deleted from `$HOME` afterwards. | [DOCS] |
| Downloaded service-account key | A long-lived JSON key. | Avoid. The owner prefers keyless. | — |

**Local machine facts**
- `gcloud` is installed but **does not run**: it needs Python, which is missing [REPO]. Local ADC
  impersonation therefore needs a gcloud or Python repair first. That is a tooling change needing
  approval.
- There is no ADC file at `%APPDATA%\gcloud\application_default_credentials.json` [REPO].

**Restricting authentication to the intended identity.** Impersonation can only yield the service
account(s) on which the operator was granted Token Creator [DOCS]. Grant it on the inventory service
account only, ideally with an IAM time condition [DOCS].

**Verifying the principal before scanning** [PROPOSED]:
- An impersonated ADC file names the target in its `service_account_impersonation_url` [REPO: the
  google-auth-library impersonated client]. Pin it against an expected email.
- Additionally call `projects.testIamPermissions` as that principal. Expect read permissions and no
  `datastore.entities.create/update/delete` (RD-STORAGE-04 §8).

**Preventing fallback to the production application credentials** [REPO + PROPOSED]:
- ADC resolution order is `GOOGLE_APPLICATION_CREDENTIALS`, then the well-known gcloud file, then the
  GCE metadata server [REPO].
- The application's own path (`lib/firebase/admin.ts`) uses `cert(FIREBASE_SERVICE_ACCOUNT_KEY)`
  [REPO].

So any production tool must:
- never import `lib/env` or `lib/firebase/*` (the Phase 2C.2 module guard already enforces this);
- refuse when `FIREBASE_SERVICE_ACCOUNT_KEY` or `GOOGLE_APPLICATION_CREDENTIALS` is set (already
  enforced by `checkInventoryEnvironment`);
- run outside GCE, or with `METADATA_SERVER_DETECTION=none`, so the metadata server is never tried;
- pin the impersonated principal before the first read.

**Temporary and revocable** [DOCS + PROPOSED]:
- impersonation tokens are short-lived;
- the Token Creator and viewer bindings carry `request.time < …` conditions;
- after the scan, remove the bindings, disable the service account, and revoke the ADC file (or end
  the Cloud Shell session and delete outputs).
- The default token lifetime is not stated on the pages consulted [UNVERIFIED].

**External identity provider or organization configuration?** Not for impersonation [DOCS]. Whether
an org policy restricts the IAM Credentials API or impersonation in this project is [UNVERIFIED].

## 3. Firestore collection-level access feasibility

**There is no true collection-level IAM.**

| Mechanism | Granularity | Enforced by | Label |
|---|---|---|---|
| IAM roles (`roles/datastore.viewer`) | The whole database: read of every document | **Google Cloud IAM** | [DOCS] |
| IAM Conditions | Per **database** (`resource.name == "projects/P/databases/D"`) and time. Collection or document attributes are **not documented**. | Google Cloud IAM | [DOCS]; collection-level: **not supported / not documented** |
| Firestore Security Rules | Per path (collection or document pattern). **Not per field**: a readable document is returned whole. | Firestore, but **only for client (end-user) identities**. "The server client libraries bypass all Cloud Firestore Security Rules." | [DOCS] |
| Current `firestore.rules` for the five paths | Client reads are denied today (`mediaGalleries`, `mediaAssets`, `mediaSettings` are `if false`; `events/{slug}` and `system` have no allow rule) | Firestore rules | [REPO] |
| Query `select` / document `mask` | Per **field**: returns only listed fields | **Application code only.** Documented as a projection, not access control. | [DOCS] |
| Managed export `--collection-ids` | Per collection group, whole documents, **no field filtering**. Needs Import Export Admin plus Storage Admin. | IAM (export permission is itself broad) | [DOCS] |
| Isolated project / dataset | Only what a trusted extractor copies into it | **A separate security boundary** (a different project or files, with no access to production) | [PROPOSED] |

**Why the five collections are not "safe" even if isolated** [REPO, from document shapes]:
- **`events/{slug}`** holds:
  - organizer name, email, phone and bio;
  - support email and phone;
  - venue address;
  - online `meetingUrl` and `passcode`;
  - integration webhook URLs;
  - **`accessControl.approvedContacts[]` (third-party names, mobile numbers, emails)**;
  - an `inviteCode` secret;
  - speakers;
  - moderation and cancel reasons;
  - pricing.
- **`system/businessConfiguration`** holds platform contact details and confidential pricing, fee and
  settlement policy. It holds no secrets.
- **`mediaAssets`** holds `originalFilename`, which can contain names or bib numbers, and
  `uploadedBy`.
- **`mediaGalleries` and `mediaSettings`** hold uids and organizer-typed names only.
- **Other documents in `system`** hold sweep cursors and policy only. No secrets.
- No same-named subcollections exist, so a collection-ID export would not over-reach structurally.

**Conclusion.** Neither IAM nor a collection export can keep the scanner away from attendee contact
data in `events/{slug}`. Rules can limit paths, but still return whole event documents. **Only
field-level projection removes that data, and only application code can do field projection.** So
the limited-exposure goal is met by **moving the production read into a small, purpose-built
extractor** whose output contains allow-listed fields only. The scanner then never touches
production.

## 4. Cloudflare R2 metadata-only access feasibility

| Question | Answer | Label |
|---|---|---|
| Object Read only scoped to individual buckets? | **Yes**, for API tokens. | [DOCS] |
| Restricted to object prefixes? | **API tokens: not documented.** **Temporary credentials: yes**: `prefixes` (key-prefix match) and `objects` (exact keys), one bucket per credential, never above the parent token. | [DOCS] |
| List and HEAD without downloading content? | **API tokens and `object-read-only` scope: no.** Read includes `GetObject`. **Temporary credentials with `actions`:** the documentation says credentials can be narrowed by action (for example `GetObject` and `HeadObject` without listing), but **only via local JWT signing, not the API**. A list-and-HEAD-without-GET action set is **implied but not shown verbatim**. | [DOCS]; exact action set **[UNVERIFIED]** |
| Temporary credentials narrower than ordinary tokens? | **Yes**: bucket, path, scope and TTL (the TTL limits are not stated). | [DOCS] |
| Metadata-only intermediary? | **Yes**: a Worker with an R2 binding. `head()` returns metadata only, and `list({ include: ['httpMetadata'] })` returns size, ETag and contentType. The binding itself has full bucket access, so the Worker's code is the boundary. | [DOCS] (behaviour); boundary = application code in a separate runtime |
| Content-Type from LIST alone? | S3 ListObjectsV2 gives key, size and ETag. The type needs HEAD, or the Worker's `list` with `httpMetadata`. | [INFERENCE] |

**Practical minimum without new infrastructure.** The owner creates a short-lived parent token
(Object Read only, the two buckets). The owner then locally signs a **temporary credential limited to
`ListObjectsV2` + `HeadObject` on prefix `events/`**, if action narrowing is confirmed, with the
shortest TTL. Only that derived credential is handed to the metadata extractor, and the parent token
is revoked after use.

If action narrowing cannot be confirmed, use path-scoped `object-read-only` on `events/`, and
**accept** that GET of photo, certificate and document objects under `events/` remains technically
possible. Mitigate with a short TTL, a code allow-list (only List/Head commands are sent), and
immediate revocation.

## 5. Privacy and personal-data exposure

| Data class | Approach A (direct service account + R2 token) | Approach B (keyless + R2 token) | Approach C (extractor + metadata dataset) |
|---|---|---|---|
| Registrations, payments, payouts, attendee documents (other collections) | **Readable** (database-wide IAM) | **Readable** (database-wide IAM) | Readable by the *extractor identity only*. The scanner and operator outputs never contain them. |
| Event organizer and approved-contact PII, meeting passcodes, invite codes | **Fetched** (whole event documents) | **Fetched** | **Not fetched** (field mask: uid, draftId, lifecycleStatus, status, moderationStatus) |
| Business pricing | Fetched | Fetched | Not fetched (mask `mediaStudio` only) |
| `originalFilename`, `uploadedBy` | Fetched | Fetched | Not fetched (masked out) |
| R2 object bodies (attendee photos, certificates, registration documents) | Downloadable | Downloadable | List/HEAD-only temporary credential, or a Worker (no body path) |
| Credential on the operator machine | Long-lived key | Refresh token (ADC), or none in Cloud Shell | None in the scanner. The extractor runs keyless in Cloud Shell. |

No real personal data was read or exported in this phase.

## 6. Environment separation matrix (PROPOSED; nothing changed)

**Firebase / Google**

| Variable | Local emulator | Preview | Production | Notes |
|---|---|---|---|---|
| `FIREBASE_SERVICE_ACCOUNT_KEY` | **absent** | **absent** (or a *Preview-project* key) | production key (**rotate after Preview separation**) | Never shared across targets |
| `NEXT_PUBLIC_FIREBASE_*` (project id, keys) | `demo-registerdesk` | Preview project, or absent | `registerdesk-c91a3` | Must agree with the service-account project |
| `FIRESTORE_EMULATOR_HOST`, `GCLOUD_PROJECT` | loopback, `demo-…` | absent | absent | Never in Vercel |
| `GOOGLE_APPLICATION_CREDENTIALS` | absent | absent | absent | Inventory tooling refuses it |

**Cloudflare R2**

| Variable | Local emulator | Preview | Production | Notes |
|---|---|---|---|---|
| `R2_ACCOUNT_ID` | absent | account | account | — |
| `R2_BUCKET` | absent | `registerdesk-preview-assets` | `registerdesk-assets` | **Never the production bucket in Preview** |
| `R2_ACCESS_KEY_ID` / `R2_SECRET_ACCESS_KEY` | absent | a Preview token scoped to Preview buckets | a **new** production token (Object R/W, two buckets) | **Rotate before public writes**: the current pair was exposed to every Preview build |
| `R2_BUCKET_ENV` | absent | `preview` | `production` | Must equal `VERCEL_ENV` (code guard, not a boundary) |
| `R2_PUBLIC_BUCKET` / `R2_PUBLIC_BUCKET_ENV` | absent | Preview public bucket + `preview`, or absent | `registerdesk-public` + `production` | Bucket name and env tag must agree |
| `R2_PUBLIC_URL` | absent | absent (or the Preview public domain) | the public-bucket custom domain, **set last** | Never on `registerdesk-assets` |

**Inventory tooling** (scanner, extractor): **no Vercel variables at all.** It runs locally or in
Cloud Shell with its own short-lived identities.

**Preventing Preview from reaching Production.** Only separate credentials and buckets do this, a
real boundary. The `R2_*_ENV` and `VERCEL_ENV` guards prevent mistakes only, because Preview code
holding production credentials can bypass them [REPO]. With no production credential in the Preview
target, Preview cannot reach production data.

## 7. Comparison of access architectures

| Criterion | **A.** Direct read-only service account (key) + R2 token | **B.** Keyless service account (impersonation) + R2 token | **C.** Restricted metadata extraction + metadata-only dataset |
|---|---|---|---|
| Data exposure | Whole database; whole R2 buckets incl. bodies | Whole database; whole R2 buckets incl. bodies | Scanner: **only allow-listed fields**, and no production access at all. Extractor: database-wide *ability*, but fetches masked fields only. |
| IAM enforcement | Read-only (viewer), database-wide, time condition | Same, plus impersonation limited to one service account | Same for the extractor identity. **The scanner holds no production IAM at all.** |
| Field limitation | none | none | Application-enforced (masks) in a small, reviewed extractor |
| Credential handling | Long-lived JSON key on disk (rejected by owner) | Refresh token in ADC (local) or none (Cloud Shell) | Keyless extractor in Cloud Shell; derived R2 temporary credential; **the scanner holds none** |
| Operational complexity | Low | Low–medium (gcloud repair or Cloud Shell) | Medium: two small extractors + an import into the local emulator + the existing 2C.2 wrapper |
| Auditability | Data Access logs (if enabled) | Same, attributed to the impersonating user | Same; plus the extractor's output is a reviewable file |
| Revocation | Delete key, remove binding | Remove bindings; revoke ADC | Remove bindings, revoke the parent R2 token; temporary credential expires |
| Suits a one-time inventory | Yes, but over-exposed | Yes, but over-exposed | **Yes.** The heavy lifting (scan, merge, plan) is already built and emulator-tested. |
| Main risks | Key leak; PII exposure | PII exposure; refresh-token handling | Extractor bug could over-fetch (mitigate: fixed masks + tests + output schema check); masks are **not** an IAM boundary |

## 8. Recommended architecture: C, "metadata extraction, then offline scan"

```
 Cloud Shell (owner signed in; keyless)                        Operator machine (no production credentials)
 ┌──────────────────────────────────────────────┐               ┌───────────────────────────────────────────────┐
 │ firestore-metadata-extract                    │  sanitized    │ Firestore EMULATOR seeded from the dataset     │
 │  impersonates rd-inventory-extractor@ (viewer, │  JSON ───────►│  (loopback, demo- project)                     │
 │  time-bound) · reads ONLY the 5 paths with     │               │ scripts/inventory-emulator.ts (Phase 2C.2)     │
 │  FIELD MASKS · output schema-checked           │               │  + fake storage loaded from the R2 fixture     │
 ├──────────────────────────────────────────────┤  metadata     │ merge (2C.2.1) → dry-run planner (2B.2)        │
 │ r2-metadata-extract                            │  fixture ────►│ NO production identity anywhere                │
 │  derived R2 temporary credential: List+HEAD,   │               └───────────────────────────────────────────────┘
 │  prefix events/, short TTL                     │
 └──────────────────────────────────────────────┘
```

**Why.** It is the only option where the component processing the inventory never has production
access, and where attendee PII is never fetched.

**Honest boundary statement:**
- the *field* restriction is application code in the extractor;
- the *read-only* property is IAM;
- the *separation of the scanner from production* is a real boundary (no credential).

**Field allow-list** (the extractor's whole output) [PROPOSED]:

| Source | Allow-listed fields |
|---|---|
| `mediaGalleries/*` | galleryId, organizerUid, eventId, eventSlug |
| `events/{slug}` (only slugs referenced by galleries) | uid, draftId, lifecycleStatus, status, moderationStatus |
| `system/businessConfiguration` | mediaStudio |
| `mediaSettings/{uid}` | eventLimitOverrides |
| `mediaAssets` | assetId, organizerUid, eventId, eventSlug, galleryId, status, visibility, renditions.medium, renditions.thumbnail, publicCopies |

Nested field-path masks such as `renditions.medium` are [INFERENCE] from the mask documentation.
Verify before relying on them.

**Fidelity check.** Because the extractor reproduces the documents the engine reads (masked), the
Phase 2C.2 wrapper and its parity tests apply unchanged.

**Storage fixture fields.** key, size, mimeType, etag, the exact `FixtureObject` schema. Importing a
*managed export* into the emulator is not needed. It is also [UNVERIFIED] (community sources only),
and it would carry whole documents.

**Optional hardening** [PROPOSED, later]: give the extractor a **rules-enforced client identity**:
- a Firebase Auth user with an `inventoryReader` claim;
- rules allowing `get/list` on the five paths only;
- plus the field masks.

That adds a Google-enforced *path* boundary on top of the code-enforced *field* boundary. It needs a
rules change, a custom-token minting step and a rules deploy, so it is heavier.

## 9. Required owner decisions

1. **Is Preview used** (QA, reviews, webhooks)? Is Deployment Protection on? This decides between
   "remove Preview credentials" and "separate Preview project and buckets".
2. **Approve architecture C**, or accept B's database-wide exposure.
3. **Where the extractor runs**: Cloud Shell (no local credential; `$HOME` must be cleaned), or a
   repaired local gcloud with impersonated ADC (refresh token on disk, revoked afterwards).
4. **R2 metadata path**: locally signed action-scoped temporary credentials (verify List+HEAD-only
   first), or path-scoped `object-read-only` with accepted GET risk, or a Worker intermediary.
5. Whether to enable **Firestore Data Access audit logs** for the extraction window (cost and
   volume).
6. Whether the optional rules-enforced client identity (§8) is wanted.
7. A retention policy for the sanitized dataset and fixture: local only, deleted after the plan is
   reviewed.

## 10. Infrastructure steps requiring separate approval (none performed)

1. Owner dashboard checks (RD-STORAGE-04 S1/S2): public access on `registerdesk-assets`; the current
   R2 token's scope.
2. Preview: confirm usage. Then either remove all Preview credentials, or create a Preview Firebase
   project, Preview R2 buckets and a token. Split Vercel variables per target (§6).
3. Rotate the production R2 credentials and the Firebase admin key **after** Preview no longer holds
   them.
4. Enable the IAM Credentials API, if not already enabled [UNVERIFIED].
5. Create the service account `rd-inventory-extractor`. Grant it `roles/datastore.viewer` with a
   `request.time` condition. Grant the owner `roles/iam.serviceAccountTokenCreator` **on that service
   account only**, also time-bound.
6. Optionally enable Firestore Data Access logs for the window.
7. Create a short-lived R2 parent token (Object Read only, the two buckets). Sign the derived
   temporary credential (List+HEAD, `events/`, short TTL).
8. After extraction, same day: remove both bindings, disable the service account, revoke the R2
   parent token, delete Cloud Shell outputs, and review the logs.

## 11. Safe future implementation sequence

1. **Code, emulator-only, approval A:**
   - `firestore-metadata-extract` with fixed masks, an output schema validator, principal pinning,
     the env refusals and module and network guards from 2C.2, and a `--dry-run` against the
     emulator;
   - `r2-metadata-extract` with a List/Head-only command allow-list and a fixture-schema output;
   - an importer that seeds the local emulator from the sanitized dataset;
   - tests proving masked-out fields (approvedContacts, passcode, originalFilename, pricing) never
     appear in the output.
2. **Preview separation and rotation**, approval B (§10.2–3).
3. **Identity provisioning**, approval C (§10.4–7).
4. **Canary extraction** for one event; owner reviews the output files for any PII. Then the full
   extraction.
5. **Offline:** seed the emulator, run the inventory wrapper (segments and resume), merge, and plan
   (DRY-RUN).
6. **Teardown** (§10.8) and destruction of the sanitized dataset after review.

## 12. Sources (public documentation consulted 2026-11-18)

- Service-account impersonation: https://docs.cloud.google.com/docs/authentication/use-service-account-impersonation
- Workload Identity Federation: https://docs.cloud.google.com/iam/docs/workload-identity-federation
- Firestore IAM (roles, conditions): https://docs.cloud.google.com/firestore/native/docs/security/iam
- Firestore database access conditions: https://docs.cloud.google.com/firestore/native/docs/manage-databases
- Security Rules (server libraries bypass rules): https://firebase.google.com/docs/firestore/security/get-started
- Export/import (`--collection-ids`, permissions): https://docs.cloud.google.com/firestore/native/docs/manage-data/export-import
- StructuredQuery `select`: https://docs.cloud.google.com/firestore/native/docs/reference/rest/v1/StructuredQuery
- documents.get `mask`: https://docs.cloud.google.com/firestore/native/docs/reference/rest/v1/projects.databases.documents/get
- Cloud Shell: https://docs.cloud.google.com/shell/docs/how-cloud-shell-works
- R2 API tokens: https://developers.cloudflare.com/r2/api/tokens/
- R2 temporary credentials: https://developers.cloudflare.com/r2/api/s3/temporary-credentials/
- R2 Workers binding API: https://developers.cloudflare.com/r2/api/workers/workers-api-reference/
- Emulator import of managed exports (community only, hence [UNVERIFIED]): https://medium.com/firebase-developers/how-to-import-production-data-from-cloud-firestore-to-the-local-emulator-e82ae1c6ed8
