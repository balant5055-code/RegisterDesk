# RD-STORAGE-10 · P2.3 Inventory Keys: Generation, Custody, Use and Disposal (WP-5 runbook)

> **Status:** operator runbook (2026-11-24); part of **RD-STORAGE Commit 1** (the reviewed inventory baseline; production still locked: every production factory refuses and `PRODUCTION_ACTIVATION.approved` is `false`). Completes the documentation part of WP-5 in
> `RD-STORAGE-09-PRODUCTION-INVENTORY-EXECUTION-PLAN.md` (§6, §7, §10.1, go/no-go G-11/G-12, owner decision D7).
> **No real key was generated while writing this.** Production extraction is still blocked (two locks), so the
> procedures here are rehearsed in WP-11 before they are used for real.
>
> **Owner decisions K-1 to K-4 are APPROVED (2026-11-24)**, and the K-3 offline launcher is implemented
> (`scripts/inventory-offline.ts`). The remaining go/no-go dependencies are listed in §11.
>
> **Revised 2026-11-25 (WP-7-C):** the R2 credential prompts (#3 and #4), the separate input limits, cancellation,
> the R2 resume from the Firestore checkpoint and the R2 teardown now match the implemented design B
> (`scripts/inventory-extract.ts`). **Minting the R2 credentials stays a placeholder** until W7-c is reviewed and approved.
>
> **Revised again 2026-11-25 (final WP-7 documentation corrections, owner-approved):**
> - prompt #4's two conditions;
> - the keys actually checked on an R2-only resume (§2, §6, §7);
> - the Firestore checkpoint transfer and retention lifecycle (§10, §12);
> - the two-commit WP-12 decision D11 (§11).

---

## 1. The secrets in an inventory run, and what is NOT a key here

| Secret | Purpose | Entered | Needed during | Identifier (non-secret) |
|---|---|---|---|---|
| **Pseudonymization key** | Turns organizer uids into `o_…` pseudonyms (HMAC-SHA-256/96) | Hidden prompt #1 of the extraction CLI | Extraction (E3–E5), every run and resume of the window | `pseudonymization.keyId` in the dataset (16 hex) |
| **Integrity key** | Signs and verifies every artefact (HMAC-SHA-256): dataset, checkpoints, segment and merged reports | Hidden prompt #2 of the extraction CLI; then every offline step (E7–E11) | Extraction **and** all offline processing; afterwards only to re-verify retained artefacts | `integrity.keyId` in each signed artefact and in the manifest (16 hex) |

Not keys, and **never** handled like them:

- **The Google access token** (WP-2): minted by gcloud in Cloud Shell and supplied on **fd 3 as a pipe**. Never typed into a key prompt, never stored, never reused.
- **The R2 credentials** (WP-7, design B): three short-lived, exact-scope credentials (A: listing, B: public HEAD, C: private HEAD) in **two JSON bundles**, each pasted into its own hidden prompt of the extraction CLI (§5):
  - **prompt #3**, after the Firestore checkpoint: bundle 1, with A and C;
  - **prompt #4**, only when **both** conditions hold: the R2 listing is complete, **and** it found at least one approved public key. Bundle 2, with B, for exactly the keys in `<output>.public-head-keys.json`. If no approved public key exists, prompt #4 is skipped.

  Never an environment variable, a file, a command-line argument or a key prompt (#1–#2).

The two keys must be **different** (the code refuses identical keys) and must never equal any token or credential.

## 2. What the code already enforces (do not work around it)

| Rule | Where |
|---|---|
| Keys are random bytes, typed as **hex** (an even number of hex digits; all-hex input is always read as hex) or **canonical base64/base64url** | `extractionOrchestrator.ts` `decodeKeyInput` |
| **32 to 1024 bytes**; at least **16 distinct byte values**; not degenerate; passphrases are refused | `decodeKeyInput`, `integrity.ts` `assertIntegrityKey`, `pseudonym.ts` |
| Never the public fake-source test key; the two keys must differ | `assertExtractionKeys`, `assertKeysSeparate` |
| Entry only through a **hidden prompt on an interactive terminal**: raw mode, **nothing echoed (not even asterisks)**, Ctrl-C/Ctrl-D abort, buffer zeroed after use. **Two separate size limits:** a key at most **4096 bytes** (prompts #1–#2 and the offline launcher); an R2 credential bundle at most **1 MiB** (prompts #3–#4 only). **Cancellation** (SIGINT/SIGTERM): a cancelled run never shows a prompt that has not started yet, and a prompt already waiting for input ends at once | `hiddenPrompt.ts`; `MAX_R2_CREDENTIAL_BYTES` in `r2Session.ts` |
| Never as an argument, environment variable, stdin pipe or file. The CLI refuses variable names like `*INTEGRITY*`, `*HMAC*`, `*PSEUDONYM*`, `*INVENTORY_KEY*` (and token-like names) | `scripts/inventory-extract.ts`, `cloudShellEnvironment.ts` |
| A **Firestore** resume with a different pseudonymization key is refused (an R2-only resume does not compare it, §7); an artefact signed with another integrity key is refused | `firestoreMetadataExtractor.ts`, `integrity.ts` |
| Outputs only outside every repository and worktree, in a fresh owner-only file (0600 on Linux), published atomically | `outputPathPolicy.ts`, `extractionOrchestrator.ts` |

**Known limit:** a JavaScript string cannot be erased from process memory. Buffers are zeroed, but text copies may
linger until the process exits. Keep inventory processes short-lived and never take memory dumps of them.

## 3. Generating the keys (per IAM window, done by the custodian)

**When:** fresh for every extraction window (G-11), shortly before E3. Never reuse keys from an earlier window.

**Where (K-4, approved):** on the custodian's **own trusted machine**, straight into the encrypted vault (K-1),
so that Cloud Shell only ever *receives* the keys through the hidden prompt.

**How: Windows PowerShell 5.1 (the owner's machine).** Run once **per key**: two separate runs, two separate vault entries.

```powershell
# 32 random bytes from the OS CSPRNG → canonical base64 (44 characters) → clipboard. Nothing is printed or saved.
$b = New-Object byte[] 32; [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b)
[Convert]::ToBase64String($b) | Set-Clipboard; [Array]::Clear($b, 0, $b.Length)
```

Then:
1. Paste it into a **new vault entry** (K-1), named e.g. `RD inventory <window id> — pseudonymization key` (or `— integrity key`).
2. **Clear the clipboard** at once: `Set-Clipboard -Value ' '`.
3. Before you start, make sure **Windows clipboard history (Win+V) is off** and no clipboard-sync tool is running.

**Linux equivalent (only on the custodian's own Linux machine, never in Cloud Shell), in a private terminal that nobody else can see:**
`openssl rand -base64 32` (or `openssl rand -hex 32`). Copy it into the vault, then clear the screen and close the terminal.

**Never:**
- redirect the output to a file (`>`, `tee`, `Out-File`);
- generate inside the repository folder;
- put a key in a command;
- use a password-manager "password generator" (its output is not random bytes, and passphrases are refused);
- screenshot, photograph, email, chat or paste a key into any ticket, document, AI tool or repository.

**Do the keys pass the checks?** 32 random bytes in base64 (44 characters) or hex (64 characters) meet every rule in §2.
The odds of failing the 16-distinct-bytes check with 32 random bytes are negligible. If a key is ever refused as
"not random enough", throw it away and generate a new one. Never edit a key by hand.

## 4. Custody and temporary handling (D7)

- **Custodian:** the owner (D7). Only the custodian enters the keys.
- **Holding place between uses (K-1, approved):** one end-to-end-encrypted, **owner-only** password-vault entry per key, protected by MFA, not shared with anyone. Nothing else: no files, notes apps, browser storage, cloud documents or paper photos. (This replaces the plan's earlier "in memory only" wording. A resume in a new process and the offline steps both need the same keys.)
- **Clipboard:** used only for the moment of pasting into the hidden prompt or the vault. Clear it right after each paste.
- **During entry:** no screen sharing, recording or remote-support session. Nobody else watches the screen.
- **Record in the run log (non-secret):** the window id, both **key ids**, and the dataset's **integrity tag** printed at publication. Never the keys.

## 5. Entering the keys

**Extraction (Cloud Shell, E3–E5).** The CLI runs these steps in this order:
1. it checks the environment and the identity (WP-2/WP-3);
2. it prompts `Pseudonymization key (hex or base64, hidden):` (prompt #1);
3. it prompts `Integrity key (hex or base64, hidden):` (prompt #2).

For each prompt, paste the matching vault entry. Nothing appears on screen. Then clear the clipboard.
A typo is refused with a reason and the run stops; nothing is read. Start again.

In a full run (not the canary), two R2 credential prompts follow (plan §4.2, §7 E5):

4. after the Firestore stage, the CLI publishes the signed Firestore checkpoint (an R2-only resume from a checkpoint
   publishes none, §7), prints how many exact private object paths credential C must cover, and prompts `R2 listing + private HEAD credentials (JSON, hidden):` (prompt #3: bundle 1, A and C);
5. only when the listing is **complete** **and** found at least one approved public key, it writes
   `<output>.public-head-keys.json`, prints the key count, the file path and its SHA-256, and prompts
   `R2 public HEAD credential (JSON, hidden):` (prompt #4: bundle 2, B for exactly those keys).
   - If the listing is incomplete, prompt #4 never appears and nothing is HEADed.
   - If the listing is complete but found no approved public key, no key list is written and prompt #4 is skipped. The private HEADs (credential C) still run.

**Minting the R2 credential bundles: PLACEHOLDER (W7-c).** No approved minting procedure or tool exists yet. Until W7-c
has been separately reviewed and approved, do not create bundles by hand or with any other tool. A bundle that does
not match exactly what the run needs (scopes, keys, buckets, expiry) is refused, and the R2 stage stops (§7).

**Never:**
- type or paste a key or a credential bundle into the shell command line, a file, an environment variable or fd 3;
- feed the CLI from a pipe (it refuses a non-terminal stdin).

The token goes on fd 3, the keys only into prompts #1–#2, and the R2 credential bundles only into prompts #3–#4.

**Offline processing (operator machine, E8–E11): the restricted launcher (K-3).** The four offline tools accept the
integrity key only from a parent process over a private IPC channel. The launcher is that parent:

```
JITI_TSCONFIG_PATHS="$PWD/tsconfig.json" node node_modules/jiti/lib/jiti-cli.mjs scripts/inventory-offline.ts \
  <import | scan | merge | plan>  [the tool's own arguments…]
```

1. It refuses anything other than those four tool names (no paths, executables or commands). It also refuses key-
   or token-like options and environment variables, all **before** asking for the key.
2. It prompts `Integrity key (hex or base64, hidden):`. Paste the vault entry (nothing is shown), then clear the clipboard.
   It needs an interactive terminal; a pipe is refused.
3. It checks the key with the same strict rules and prints `integrity key id: …`. **Compare it with the run log** before going on.
4. It starts exactly that one tool (never through a shell) and hands the key over in memory when the tool asks.
   The tool then verifies every artefact's HMAC and key id itself. A wrong key is refused by the tool
   ("signed with a different integrity key"), and no output is written.
5. It exits with the tool's own exit code (2 = refused, 130 = interrupted). Ctrl-C stops the tool. The key never
   appears in the tool's arguments, environment, log lines or output files.

Run it once per step: `import` (E8), `scan` (E9, and `scan … --resume <checkpoint>` to continue), `merge` (E10),
`plan` (E11). The same integrity key is entered each time.

## 6. Key ids: recording and verifying

- **Pseudonymization key id:** 16 hex characters, derived from the key with SHA-256. It is stored in the dataset (`pseudonymization.keyId`).
- **Integrity key id:** 16 hex characters, an HMAC derived from the key. It is stored in every signed artefact and in the manifest (`integrity.keyId`).
- **Both are non-secret,** and the key cannot be recovered from them. Record both in the run log at the first publication.
- **Before transfer (E7):** compare the dataset's integrity tag and key id with the run log. A mismatch means the file is not the one produced; discard it (§8).
- **A wrong key is always refused,** never silently accepted:
  - "a different pseudonymization key was supplied" on a **Firestore** resume (the R2-only resume does not compare it, §7);
  - "signed with a different integrity key" when verifying.

  Do not try other keys at random. Fetch the right vault entry; if it is gone, follow §8.

## 7. Resume

- **A Firestore resume** (canary → full, or an in-progress dataset) **needs BOTH keys of the original run.** The integrity key verifies the dataset you resume from, and the pseudonymization key must have the same key id; a different one is refused.
- **Every new process re-verifies the identity first** (WP-2), on top of the key checks.
- **Canary → full:** resume the canary's signed dataset with the same two keys.
- **R2 is not resumable mid-stage, but it never needs Firestore again.** Re-run the CLI with
  `--resume <output>.firestore-checkpoint.json`. If the checkpoint was moved off Cloud Shell, restore it there first (§10).
  - **Keys on this R2-only path:**
    - the CLI still asks for both keys and checks them for strength and separation;
    - the **integrity key verifies the checkpoint**;
    - the **pseudonymization key id is not compared** on this path. That comparison applies only to a Firestore resume, and the R2 stage performs no pseudonymization.
  - **Fresh credentials and listing:** it runs the R2 stage only, with **new** credential bundles and a fresh listing; nothing from the failed attempt (credentials, listing, key list) is reused.
  - **Outputs:** outputs are never overwritten, so give a new `--output` if the failed attempt already published a final dataset. A final dataset, complete or not, cannot be resumed.
- **If the integrity key is unavailable, nothing can be resumed:** start a fresh extraction with **new** keys (§8). A lost pseudonymization key prevents a Firestore resume. Handle it per §8; the code does not detect a different pseudonymization key on the R2-only path.

## 8. Loss, compromise and recovery

| Situation | Effect | Do this |
|---|---|---|
| **Pseudonymization key lost** before extraction finishes | Can't resume, and pseudonyms can't be reproduced | Delete the in-progress artefacts; generate **new** keys; restart from E2 (re-grant the IAM window if it expired) |
| **Integrity key lost** | No artefact can be verified, so all are untrusted | Delete every artefact of that key id; generate new keys; re-extract |
| **Pseudonymization key exposed** (seen, pasted somewhere, stored in the wrong place) | Organizer pseudonyms in the dataset become re-identifiable | Treat as an incident: delete every artefact of that key id and the key; record an incident; re-extract with new keys if still needed |
| **Integrity key exposed** | Artefacts could be forged or altered undetectably | Treat everything signed with that key id as untrusted: delete it, record an incident, re-extract with new keys |
| A key typed into the wrong place (command line, env, fd 3, chat, a document) | Exposed | Treat as **exposed** (rows above). Also clear shell history and close the terminal |
| A **dataset** leaked (not a key) | Data exposure | Plan §9: delete every copy **and the pseudonymization key**, record an incident. Production is unaffected |
| The **access token** exposed (not a key) | Production read access until it expires | WP-2/E6: remove the IAM bindings now; the token dies with them. The keys are unaffected |

**Production is never affected by losing or exposing a key:** the run is read-only. Recovery always means deleting artefacts and re-extracting.

## 9. Lifetime and destruction

| Key | Destroy when | Why |
|---|---|---|
| Pseudonymization | After the **last extraction run of the window** (plan §6, E12). Recommended: right after E5 succeeds and the dataset is verified | After this, pseudonyms are irreversible for anyone, and resuming is impossible by design |
| Integrity | **K-2 (approved):** when **all** artefacts signed with it have been deleted under the retention decision (D10, at most 30 days) | Until then the artefacts can still be re-verified. After deletion it protects nothing |

**Destroy (each key):**
1. Delete the vault entry, and also from the vault's trash and version history.
2. Clear the clipboard.
3. Close every terminal used.
4. Record the destruction date and key id in the run log.

There are no key files to delete: by design none exist. If one is ever found, treat that key as exposed (§8).

## 10. Cleaning up temporary material

- **Clipboard:** cleared after every paste. Clipboard history stays off.
- **Terminals:** clear the screen and close them. Keys never appear in shell history (they are only pasted into hidden prompts), but tokens and keys must never be typed as commands.
- **R2 credential bundles:** never saved to a file. Clear them from the clipboard after each paste and at teardown (E6).
- **The Firestore checkpoint** (`<output>.firestore-checkpoint.json` and `<output>.firestore-checkpoint.manifest.json`; plan §6 lifecycle):
  1. It is published in Cloud Shell after the Firestore stage and before any R2 operation. Record the integrity tag the CLI prints for it.
  2. While an R2 rerun may still be needed (the R2 stage failed, or published an incomplete dataset that needs another attempt), **keep it**.
  3. At transfer (E7), move it and its manifest **with the dataset** into the owner's secure, private operator folder.
  4. **Compare tags:** the integrity tag stored in the checkpoint and in its manifest must equal the one recorded in the run log at publication.
     - This is a tag comparison, **not** a full HMAC verification. No step of this transfer procedure recomputes the HMAC, and there is no dedicated checkpoint-verification tool.
     - The full HMAC check with the integrity key happens only when the extraction CLI reads the checkpoint with `--resume`.
  5. Keep the transferred copy under D10, for **at most 30 days**.
  6. Delete the Cloud Shell copies only after the transfer is verified **and** no further Cloud Shell rerun is needed. Never delete the only usable checkpoint while a rerun may still be required.
  7. For another R2 attempt, restore it to Cloud Shell and rerun with fresh credentials and a fresh listing (§7).
  8. Delete every copy by the D10 deadline.
- **Cloud Shell `$HOME` persists (5 GB):**
  - after a verified transfer (E7), delete the dataset and manifest from Cloud Shell, together with the public HEAD key list. Delete the Firestore checkpoint and its manifest only as described above;
  - never keep keys or tokens there;
  - during teardown (E6), confirm nothing inventory-related remains.
- **Screenshots, recordings, notes:** none should exist. Check before closing the window.

## 11. Decisions and remaining go/no-go dependencies

| # | Decision (approved 2026-11-24) | Where applied |
|---|---|---|
| **K-1** | Keys are held between uses in an encrypted, owner-only vault entry per key (MFA), deleted per §9 | §4; plan §6, G-11, D7 |
| **K-2** | The integrity key is kept until every artefact signed with it is deleted under D10 (at most 30 days) | §9; plan §6, E12 |
| **K-3** | The restricted offline launcher `scripts/inventory-offline.ts`: four fixed tools, hidden-prompt key entry, in-memory IPC hand-over. Implemented and tested (`inventoryOfflineLauncher.test.ts`) | §5; plan WP-5 |
| **K-4** | Keys are generated on the custodian's own machine, straight into the vault | §3 |

**Remaining dependencies (outside this runbook):**

| Item | Blocks |
|---|---|
| Written owner sign-off of D7 (custodian) and D10 (retention period) | G-11, G-12 |
| WP-11 rehearsal on synthetic data: pasting into the hidden prompt in the **Cloud Shell browser terminal** (the prompt skips bracketed-paste markers; to be confirmed there), and the full key lifecycle including the launcher on the operator machine | G-2 |
| WP-12, two separate commits (owner decision D11, plan §10.1): **Commit 1**, the reviewed inventory baseline (code and documentation; production stays locked), and **Commit 2**, the separately approved production activation. Both hashes are recorded in the run log. In Commit 2, `approvalRef` names a separate, durable written owner-approval record for activation (the approved change and its scope), **never the activation commit's own hash**; activation is not approved yet | G-3 |
| W7-c: an approved procedure (or tool) for minting the R2 credential bundles from the window-only parent token; until then §5 is a placeholder | G-2, G-9 |

## 12. Key-handling checklist

**Before the window**
- [ ] D7 custodian and D10 retention signed off in writing (K-1 to K-4 are approved).
- [ ] Clipboard history off; no screen sharing or recording; vault unlocked with MFA.
- [ ] Two **new** keys generated (§3), each in its own vault entry; clipboard cleared.
- [ ] Output folder outside every repository, owner-only (G-12).

**During extraction**
- [ ] Token only on fd 3; keys only in prompts #1–#2; R2 credential bundles only in prompts #3–#4; clipboard cleared after each paste.
- [ ] Both key ids and the integrity tag recorded in the run log.
- [ ] Any refusal: stop, fix the cause, start again (no workarounds).

**After extraction (E6–E7)**
- [ ] E6: the window-only parent R2 token revoked. This invalidates A, B and C (documented by Cloudflare; to be confirmed in WP-11). Credential bundles cleared from the clipboard.
- [ ] Integrity tag and key id compared with the run log before trusting the transferred dataset.
- [ ] Firestore checkpoint and its manifest transferred **with the dataset** to the secure, private operator folder, and their integrity tag compared with the run log (a tag comparison; the full HMAC check happens only on `--resume`, §10).
- [ ] Dataset and manifest deleted from Cloud Shell `$HOME`, together with the public HEAD key list (`<output>.public-head-keys.json`) once it has been transferred or is no longer needed.
- [ ] Cloud Shell copies of the Firestore checkpoint and its manifest deleted **only** after the verified transfer and once no further Cloud Shell R2 rerun is needed (§10).
- [ ] Pseudonymization key destroyed (§9) and the date recorded.

**Offline processing (E8–E11)**
- [ ] Each step started only through `scripts/inventory-offline.ts`; the printed integrity key id matched the run log.
- [ ] The key was pasted only into the launcher's hidden prompt; clipboard cleared after each paste.

**After offline processing and retention**
- [ ] Artefacts deleted under D10 (at most 30 days), **including every copy of the Firestore checkpoint and its manifest** (`<output>.firestore-checkpoint.json`, `<output>.firestore-checkpoint.manifest.json`) **and of the public HEAD key list** (`<output>.public-head-keys.json`: object keys only, no credential, but the same sensitivity as the dataset); integrity key destroyed (K-2) and the date recorded.
- [ ] No key, token, screenshot or note left anywhere; any doubt is handled as an exposure (§8).
