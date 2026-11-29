// P2.3 WP-7 (F-2) — the R2 TEST DOUBLE: test-only sessions and the loopback signer. NOT application code; the inventory
// module guard refuses to load anything under features/media-studio/tests/ in a guarded (CLI) process.
//
//   • testDoubleSession(...) — a session established through the REAL path (full credential verification), whose
//     endpoint signing is then REVOKED (one-way): it can never sign a real R2 endpoint, activation or not;
//   • asTestDouble(session) — the same revocation for a session another component established (the stage wiring);
//   • loopbackSigner(minted, hostPort) — signs loopback requests with ONLY the raw fixture credentials this test minted
//     (bundle1 / bundle2 results), for EXACTLY one loopback host:port. It never reads a session: a session's secrets stay
//     sealed in r2Session.ts, which itself never signs for loopback.
// Imports are RELATIVE on purpose (the probes import the same modules relatively: one module instance under jiti).

import { establishR2Session, revokeR2EndpointSigning, signV4, type R2Session } from '../../inventory/extraction/production/r2Session'
import type { R2LoopbackSigner } from '../../inventory/extraction/production/r2S3Client'
import { parseLoopbackHost } from '../../inventory/inventoryGuards'
import { R2_EMPTY_PAYLOAD_SHA256 } from '../../inventory/r2NetworkPolicy'
import { fixtureMintedValues as importedFixtureMintedValues } from './r2CredentialWorld'

// F-2 (finding 1) — the fixture-provenance lookup, bound once at load (the same capture pattern as the inventory modules);
// signing uses ONLY the frozen values it returns, never a fresh read of the (mutable) credential object
const fixtureMintedValues = importedFixtureMintedValues
const NOT_MINTED = 'the test-double signer signs only credentials minted by the fixture credential world (unchanged since minting)'

/** A session for the loopback stand-in: verified exactly like a real one, then barred from ever signing a real endpoint. */
export function testDoubleSession(p: Parameters<typeof establishR2Session>[0]): R2Session {
  return asTestDouble(establishR2Session(p))
}

/** Revokes the endpoint signing of a session established elsewhere (e.g. by the R2 stage wiring); returns it. */
export function asTestDouble(session: R2Session): R2Session {
  revokeR2EndpointSigning(session)
  return session
}

/** What a bundle1 / bundle2 result carries (the test minted it, so the test knows its raw values). */
export interface MintedBundle { blob: { credentials: Record<string, { bucket: string; accessKeyId: string; secretAccessKey: string; sessionToken: string }> } }

/**
 * The loopback signer for credentials THIS TEST minted: one raw fixture credential per role (the latest bundle carrying
 * a role wins; `minted` is read at signing time, so a test may append the bundle 2 it mints later), signing ONLY for
 * the exact loopback `hostPort`. It refuses any other host (every real R2 host included) and any role it did not mint —
 * and, unless `anyBucket` (a wrong-purpose test that wants the stand-in to reject it), any other bucket. Its errors name
 * conditions only — never a key id, secret or token.
 */
export function loopbackSigner(minted: readonly MintedBundle[], hostPort = '127.0.0.1:9', opts: { anyBucket?: boolean } = {}): R2LoopbackSigner {
  const exact = parseLoopbackHost(hostPort)
  if (!exact || exact.hostPort !== hostPort) throw new Error('the test-double signer needs an exact loopback host:port')
  // F-2 (finding 1) — provenance: every credential handed over must be one the fixture minted, for that role, unchanged;
  // checked now (fail fast) and again at signing time (the bundles are read then, and could have been altered since)
  const credentialsOf = (m: MintedBundle) => (m && typeof m === 'object' && m.blob && typeof m.blob === 'object' && m.blob.credentials && typeof m.blob.credentials === 'object' ? m.blob.credentials : null)
  for (const m of minted) {
    const creds = credentialsOf(m)
    if (!creds) throw new Error(NOT_MINTED)
    for (const [role, c] of Object.entries(creds)) if (!fixtureMintedValues(c, role)) throw new Error(NOT_MINTED)
  }
  const lookup = (role: string) => {
    let found: { bucket: string; akid: string; secret: string; token: string } | undefined
    for (const m of minted) {
      const c = credentialsOf(m)?.[role]
      if (!c) continue
      const rec = fixtureMintedValues(c, role)
      if (!rec) throw new Error(NOT_MINTED)
      found = { bucket: rec.bucket, akid: rec.accessKeyId, secret: rec.secretAccessKey, token: rec.sessionToken }
    }
    return found
  }
  const sign: R2LoopbackSigner = r => {
    if (!r || typeof r !== 'object' || r.host !== hostPort) throw new Error('the test-double signer signs only for its own loopback endpoint')
    const k = lookup(r.role)
    if (!k || (!opts.anyBucket && k.bucket !== r.bucket)) throw new Error('the test-double signer did not mint a credential for this role and bucket')
    const signed = signV4({
      method: r.method, host: r.host, path: r.path, query: r.query, headers: { 'x-amz-content-sha256': R2_EMPTY_PAYLOAD_SHA256 }, payloadHash: R2_EMPTY_PAYLOAD_SHA256,
      region: 'auto', service: 's3', accessKeyId: k.akid, secretAccessKey: k.secret, sessionToken: k.token, amzDate: r.amzDate,
    })
    const { host: _h, ...headers } = signed.headers
    void _h
    return headers
  }
  return Object.freeze(sign)
}
