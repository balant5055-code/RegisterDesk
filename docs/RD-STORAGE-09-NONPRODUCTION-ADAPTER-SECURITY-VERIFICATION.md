# RD-STORAGE-09 Phase 2C.6: Non-production adapter security verification

**Status:** local implementation and tests only (2026-11-18); part of **RD-STORAGE Commit 1** (the reviewed inventory baseline; production still locked: every production factory refuses and `PRODUCTION_ACTIVATION.approved` is `false`).
- **The metadata Worker (design A, §3) was REJECTED (decision D4 = B).** Its prototype files are kept on disk but are
  **not** part of RD-STORAGE Commit 1; this section is kept as the record of the evaluated design.
- No Google Cloud, Cloudflare or Vercel account or API was accessed.
- No credential, token, service account or Worker was created or deployed.
- Production factories still refuse with `AdapterNotApprovedError`.

**Labels**
- **[LOCAL TEST]** verified by tests in this repository.
- **[DOCS]** official public documentation (sources in §14).
- **[UNVERIFIED]**
- **[NEEDS CF TEST]** requires a non-production Cloudflare test.
- **[OWNER]** requires owner verification.

## 1. Firestore keyless identity contract

File: `extraction/production/firestoreAuthContract.ts`. It is pure: it never authenticates, mints a
token or reads a file. Evidence is supplied to it.

**`evaluateKeylessAuth(config, evidence, env)` accepts only when all of these hold** [LOCAL TEST]:

| Requirement | How it is checked |
|---|---|
| Approved service account | `approvedPrincipal` = `rd-inventory-extractor@<project>.iam.gserviceaccount.com` |
| Approved project | `effectiveProjectId === projectId` (explicit; never inferred; `demo-` refused) |
| Approved database | `effectiveDatabaseId === databaseId` (explicit) |
| Verified effective principal | tokeninfo `email === approvedPrincipal`; a tokeninfo error = refusal |
| Keyless | `credentialSource` ∈ {impersonated ADC from an **authorized_user** source, Cloud Shell `--impersonate-service-account` targeting exactly the principal} |
| No key, no app credentials | refuses `service-account-key` sources, ADC with a `service_account` source credential, `FIREBASE_SERVICE_ACCOUNT_KEY`, `GOOGLE_APPLICATION_CREDENTIALS` |
| No metadata fallback | refuses `metadata-server` sources; requires `METADATA_SERVER_DETECTION=none` |
| No Firebase Admin | the production modules import no SDK (static test); `lib/firebase/*` is blocked by the 2C.2 module guard |
| No unapproved delegation | every delegate must be listed in `approvedDelegates` (default: none) |
| Exact permissions | `testIamPermissions` over `TESTED_PERMISSIONS` must include `datastore.entities.get/list` and nothing outside {`entities.get`, `entities.list`, `databases.get`, `databases.getMetadata`} |
| No fallback | any failure returns the reasons. `simulateContractVerifiedSource` then **throws** and returns nothing; no read happens (tested: 0 reads). |

The same shape runs through the shared conformance suite as "keyless-contract simulation": a fake
inner source presented with the verified identity. It also proves the extractor refuses a
**different project** and a missing pseudonym key for non-fake identities.

## 2. Authentication refusal conditions (all [LOCAL TEST])

The contract refuses each of these:
- a different service account (ADC target or Cloud Shell target);
- an unexpected effective principal;
- a different project or database;
- a key-based identity;
- a key file as the ADC source;
- metadata-server credentials;
- an unknown source;
- missing evidence or missing token info;
- a failed verification;
- missing permissions;
- excessive permissions (write, or another service);
- unknown permissions;
- unapproved delegation;
- `GOOGLE_APPLICATION_CREDENTIALS`, `FIREBASE_SERVICE_ACCOUNT_KEY`, or a missing
  `METADATA_SERVER_DETECTION=none`;
- a wrong principal pattern or database id.

**Messages never echo token or key material** (tested).

## 3. R2 metadata Worker architecture (local, undeployed prototype — REJECTED, D4 = B; not committed)

**Files**
- `inventory/worker/metadataWorker.ts`: the module Worker, `fetch(request, env)`.
- `inventory/worker/accessJwt.ts`: Access JWT verification.
- `inventory/worker/workerMetadataSource.ts`: an `R2MetadataSource` client with an **injected**
  transport. Tests inject the in-process Worker; there is no network transport.

**Routes (GET only)**

| Route | Purpose | Notes |
|---|---|---|
| `/v1/identity` | Caller, permitted operations, bucket names | |
| `/v1/list?side=public&prefix=…[&cursor][&limit≤1000]` | List an approved **public** photo prefix | The private bucket is never listed |
| `/v1/head?side=private\|public&key=…` | HEAD of an approved photo medium/thumbnail key | |

**Pipeline**
1. Method, path and size checks (405 / 404 / 414).
2. **Access JWT** (§4) → 401.
3. **Per-caller operation authorization** → 403.
4. **Rate limit** → 429.
5. **Strict server-side parameter validation** (§5) → 400, *before any bucket is touched*.
6. Bucket call **through a `metadataOnly()` wrapper** that exposes only `head`/`list`, with an
   upstream timeout (504).
7. **Sanitized** output: key, size, contentType, etag (`lastModified` null).

**Errors** are generic codes: `unauthorized`, `forbidden`, `invalid_request`, `not_found`,
`upstream_denied`, `upstream_unavailable`, `upstream_timeout`, `upstream_malformed`,
`rate_limited`. No upstream text, key or token is echoed.

**Logs** contain `{route, status, code}` only.

**Bindings:** exactly `PRIVATE_BUCKET` and `PUBLIC_BUCKET`. Any other binding in `env` is never
referenced (tested with an `OTHER_BUCKET` that stays untouched).

**Client.** `connectWorkerMetadataSource` first calls `/v1/identity` and refuses:
- unexpected bucket names;
- a caller with any operation beyond identity/list/head;
- a non-https origin.

It validates every response against the metadata contract; an extra field trips. The production R2
factory still refuses.

## 4. Request authentication

**The documented Cloudflare mechanism** [DOCS] is **Cloudflare Access**:
- Access validates the caller at the edge (for example with a **service token**) and forwards a
  signed JWT in **`Cf-Access-Jwt-Assertion`**.
- The Worker must validate it: **RS256**, `kid` matched against
  `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs`, **`aud`** containing the application
  AUD tag, **`iss`** equal to the team domain, **`exp`** in the future, **`nbf`** not in the future.

**The prototype** implements exactly this with WebCrypto (no package). Every failure returns the
same 401 body, so there is no oracle. [LOCAL TEST]
- **Caller identity:** a configurable claim (`CALLER_CLAIM`, default `common_name`). **Which claim
  identifies a service token is [UNVERIFIED]** (not on the consulted page).
- **Authorization:** a per-caller operation allow-list (`AUTHORIZED_CALLERS`).
- **Rate limiting:** the documented Rate Limiting binding (`limit({key}) → {success}`). It is
  **approximate and per location** [DOCS]; a strict global limit would need Durable Objects.
- **JWKS in a deployed Worker:** fetched from the certs URL and cached (rotation-aware). The caching
  design is [UNVERIFIED]; the prototype takes the JWKS as configuration.

## 5. Approved key patterns (enforced server-side)

- **HEAD:** the Phase 1 allow-list `classifyPublicObjectKey`:
  `^events/<slug>/photos/(medium|thumbnail)/<lowercase uuid>\.(jpg|png|webp|avif)$`, with the slug
  being letters, digits, `-` and `_`, starting and ending alphanumeric. In addition:
  - no `%` (any remaining encoding);
  - no backslash or control characters;
  - no empty, `.` or `..` segments;
  - at most 300 characters;
  - the raw query must not contain `%25` (double encoding).
- **LIST:** `^events/<slug>/photos/(medium|thumbnail)/$` (also `assertPublicListPrefix`), public side
  only; `limit` an integer 1–1000; `cursor` a safe charset only.
- **Parameters:** exact names per route; no duplicates or unknown parameters.

## 6. R2 operation restrictions

| Restriction | Enforced by | Status |
|---|---|---|
| Only `head`/`list` called on bindings | `metadataOnly()` wrapper; static source check (no `.put/.delete/.get(` on bindings, no multipart or presign, no body/arrayBuffer/text/json reads) | [LOCAL TEST] |
| get / put / delete / copy / multipart / presign trip | fake binding proxy | [LOCAL TEST] (proves *this code* never calls them) |
| No other bucket | only two bindings referenced; `side` ∈ {private, public}; `OTHER_BUCKET` untouched | [LOCAL TEST] |
| `head()` returns no body | R2 Workers API | [DOCS] |
| **A real binding is read-only** | **Nothing**: an R2 binding grants full access to its bucket | **Not enforceable by the Worker.** This is a code-enforced boundary only. |

## 7. Worker adversarial test results (`inventoryWorkerSecurity.test.ts`: 16 tests, all pass)

**Authentication: 13 token cases, one identical 401, nothing touched.** Missing, malformed,
two-part, wrong signature, unknown `kid`, `alg:none`, HS256 header, expired, not-yet-valid, wrong
audience, wrong issuer, unknown caller, no caller claim.

**Authorization and limits**
- An unauthorized operation → 403, nothing touched.
- Excessive rate → 429, before any bucket access.
- POST/DELETE → 405; an unknown route (including `/v1/get`, `/v1/presign`) → 404; an oversized URL
  → 414.

**Key validation: 19 unapproved keys → identical 400, nothing touched.** Invalid slug (dot, empty),
traversal, leading traversal, **encoded traversal**, backslash, absolute key, **original rendition**,
**certificate**, **registration document**, **attendee photo**, **branding**, **marketing**,
unsupported extension, double extension, uppercase UUID, non-UUID name, extra segment, control
character.

**Parameters: 13 cases → 400, nothing touched.** Double encoding, duplicate parameter, unknown
parameter, cross-bucket `side`, missing key, private listing, broad `events/` prefix, original
prefix, certificate prefix, `limit` 1001, `limit` 0, non-numeric `limit`, control-character cursor.

**No existence oracle:** an unapproved key that exists and one that doesn't produce byte-identical
responses.

**Sanitized output**
- HEAD returns exactly `{key, size, contentType, etag, lastModified: null}`: no EXIF, custom
  metadata, URL or bytes.
- LIST returns `{items[key, size, etag, lastModified], nextCursor}`.
- Rich or unexpected binding fields (body, EXIF, signedUrl) are never forwarded.
- Malformed size, key or ETag → 502 `upstream_malformed`.

**Failures:** not found → 404; access denied → 502 `upstream_denied`; other error → 502
`upstream_unavailable`; timeout → 504. No upstream text is ever echoed.

**Logs:** `{route, status, code}` only; no token, key or slug.

**Binding tripwires:** get/put/delete/multipart/copy/presign; `OTHER_BUCKET` untouched; only HEAD
calls on the private bucket.

**Client:** refuses wrong buckets, invalid auth, non-https origins and a Worker advertising `put`;
trips on extra response fields.

## 8. Adapter conformance results (`inventoryAdapterConformance.test.ts`)

The shared suite now runs, unchanged, against **four** subjects. All pass.

| Subject | Firestore suite | R2 suite |
|---|---|---|
| Fake Firestore source | ✓ | |
| **Keyless-contract simulation** | ✓ (plus project-pinning and key-required checks for non-fake identities) | |
| Fake R2 source | | ✓ |
| **Metadata Worker prototype** (in process, fake bindings, via its client) | | ✓ |

**Suite coverage**
- Read-only surface; identity verified and pinned.
- Collection and key allow-lists; no original access; no content reads; no URL or sign members.
- Field projection; missing objects absent; access denied; timeouts; incomplete pagination and
  truncation; sanitized errors.
- Production design checks: configuration, ADC and principal pinning, permissions, request masks,
  Worker request/response contract, and the temporary-credential policy.
- The production factories refuse.

**Keyless contract:** `inventoryKeylessContract.test.ts`, 22 tests.

## 9. Preview owner-verification checklist (Vercel): every item [OWNER]

Read-only checks; **change nothing**. Do not infer the answers from repository code.

1. **Do Preview deployments exist?** Project → Deployments → filter Environment = Preview. Note the
   count and the most recent date.
2. **Does anyone use them?** Ask the team whether Preview URLs are used for QA, stakeholder review
   or webhook testing. Check Project → Analytics or Logs for Preview traffic.
3. **Is Deployment Protection on?** Project → Settings → Deployment Protection: Vercel
   Authentication / Password Protection for Preview, and whether any bypass for automation exists.
4. **Which Firebase and R2 variables reach Preview?** Project → Settings → Environment Variables →
   filter Preview. List the *names* only for `FIREBASE_SERVICE_ACCOUNT_KEY`, `NEXT_PUBLIC_FIREBASE_*`
   and `R2_*`.
5. **Does Preview share production credentials?** For each, is it one entry targeting
   "Production, Preview"? An earlier read-only check found this for all of them; reconfirm. Also
   check whether **Git auto-deploy** builds Previews for every pushed branch.

## 10. Cloudflare owner-verification checklist: every item [OWNER]

1. **Public access on `registerdesk-assets`.** R2 → bucket → Settings → Public access: the r2.dev
   subdomain must be **Disabled**, and Custom Domains **none**.
2. **Bucket-level public configuration for all buckets.** For `registerdesk-assets` and
   `registerdesk-public`: public access state, CORS policy, lifecycle rules.
3. **Current API token scope.** R2 → Manage API tokens. For the token(s) the app uses: permission
   (Admin vs Object, Read vs Read & Write), **bucket scope** (all vs specific), expiry, IP filtering.
4. **Shared tokens.** Whether the same token or access key pair serves both Preview and Production.
   Compare with the Vercel finding in §9.5.
5. **Can a Worker binding be restricted to the intended bucket?** Confirm in the Workers / R2
   bindings documentation and account settings that a binding names exactly one bucket, and that no
   account policy grants Workers broader R2 access. [NEEDS CF TEST] for confirmation in a test
   account.

## 11. Worker vs temporary credentials

| Property | A. Metadata Worker | B. Action-limited temporary credentials |
|---|---|---|
| Bucket isolation | One binding per bucket ([DOCS]: binding names a bucket); prototype references only two [LOCAL TEST] | One bucket per credential [DOCS] |
| Prefix enforcement | Worker code (strict, tested) [LOCAL TEST] | `prefixes`/`objects` [DOCS]; prefix-count limits [UNVERIFIED] |
| List access | Public prefixes only (code) [LOCAL TEST] | `ListObjectsV2` if granted [DOCS] |
| HEAD access | Approved keys only (code) [LOCAL TEST]; `head()` returns no body [DOCS] | `HeadObject` if granted [DOCS] |
| **Object-content access** | **Possible for the binding**; prevented only by code [LOCAL TEST] | **Prevented only if Cloudflare enforces the action list**; this exact list-and-HEAD-without-GET set is [UNVERIFIED] → [NEEDS CF TEST] |
| Write/copy/delete | Binding can; code never does [LOCAL TEST] | Excluded by the action list (if enforced) [NEEDS CF TEST] |
| Authentication | Cloudflare Access JWT [DOCS]; prototype validation [LOCAL TEST]; service-token caller claim [UNVERIFIED] | Possession of the credential (bearer); signed locally from a parent token |
| Auditability | Worker logs `{route, status, code}` + Access logs [DOCS: Access logs; details UNVERIFIED] | R2 request logging [UNVERIFIED] |
| Revocation | Delete the Worker, the Access policy or the service token | TTL expiry; revoke the parent token |
| Complexity | Higher: Worker deploy, two bindings, Access application, service token, JWKS handling | Lower: a signing step and a parent token |
| Operational risk | Long-lived code with full-access bindings; a code bug could expose content | A misconfigured action list grants GET; the parent token exists briefly |

**Recommendation (conditional; neither is production-safe on local tests alone)**
- **Prefer B** (temporary credentials) **if and only if** a non-production Cloudflare test proves
  all of the following. B then has no long-lived component holding full bucket access, and the
  restriction lives in Cloudflare, not in code.
  - a locally signed credential with actions `[ListObjectsV2, HeadObject]` and per-event photo
    prefixes **denies** `GetObject`, `PutObject`, `CopyObject` and `DeleteObject`;
  - it denies keys outside its prefixes;
  - it expires at its TTL.
- **Otherwise choose A** (the Worker), and only after:
  1. a security review of the Worker code;
  2. an Access application with a dedicated service token and an AUD-restricted policy;
  3. confirmation of the service-token caller claim;
  4. bindings to exactly the two buckets;
  5. a non-production deploy repeating §7 against a test bucket (including the existence-oracle and
     no-body checks);
  6. a rate limiter configured.
- **In both cases** the extractor's approved-key boundary and the metadata contract checks stay in
  place as a second layer.

## 12. Security limitations

- **A real R2 binding is not read-only.** The Worker's restriction is code. Fake-binding tripwires
  prove the code paths, not Cloudflare permissions.
- **Access JWT validation is tested only against locally generated keys.** Real Access behaviour
  (claims, rotation, service-token claim names) is [UNVERIFIED] until a non-production deployment.
- **The rate limiter is approximate and per location** [DOCS].
- **The keyless contract judges supplied evidence.** Collecting that evidence (ADC file contents,
  tokeninfo, testIamPermissions) is future adapter work, unimplemented and needing approval. Until
  then the contract is a specification with tests.
- **Firestore read access stays database-wide in IAM** (RD-STORAGE-06). Field minimization is
  application-enforced.
- **Logs and responses are generic by design.** Diagnosing a production failure will rely on
  Cloudflare and Google audit logs, not Worker output.

## 13. Exact approvals still required before production access

1. **Owner verifications:** §9 (Vercel) and §10 (Cloudflare), recorded in writing.
2. **Preview remediation** per RD-STORAGE-06 §6 after §9: remove Preview's production credentials;
   rotate production R2 credentials and the Firebase key.
3. **Firestore identity:**
   - enable the IAM Credentials API;
   - create `rd-inventory-extractor@registerdesk-c91a3.iam.gserviceaccount.com` with time-bound
     `roles/datastore.viewer`;
   - grant the owner time-bound `roles/iam.serviceAccountTokenCreator` on that account only;
   - choose Cloud Shell or repaired local gcloud.
4. **Implementation approval for the production Firestore adapter.** It must collect the §1 evidence
   and pass the contract and the conformance suite against a non-production double.
5. **R2:**
   - a **non-production Cloudflare test** of design B (§11);
   - if it fails, approval to build an Access application and service token and deploy design A to
     a **test** account and bucket, repeating §7;
   - then a decision record and implementation approval.
6. **Retention and deletion procedure** (RD-STORAGE-08 §8) and pseudonym-key custody.
7. **Canary extraction** of one event, with owner review of the dataset; then the full extraction;
   then teardown.

## 14. Sources (public documentation)

- Cloudflare Access, validate JWTs: https://developers.cloudflare.com/cloudflare-one/identity/authorization-cookie/validating-json/
- Workers Rate Limiting binding: https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/
- R2 Workers API (head/list, bindings): https://developers.cloudflare.com/r2/api/workers/workers-api-reference/
- R2 temporary credentials: https://developers.cloudflare.com/r2/api/s3/temporary-credentials/
- R2 API tokens: https://developers.cloudflare.com/r2/api/tokens/
- Google service-account impersonation: https://docs.cloud.google.com/docs/authentication/use-service-account-impersonation
- Firestore IAM: https://docs.cloud.google.com/firestore/native/docs/security/iam
