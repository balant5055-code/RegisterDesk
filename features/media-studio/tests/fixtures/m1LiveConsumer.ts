// Test-only CANARY for fixtures/m1RebindProbe.ts — NOT a test file and never imported by the app.
//
// P2.3 WP-7 (M-1) — it calls the activation check and the guard policy THROUGH THE LIVE IMPORT BINDING (no capture), the
// way the guard did before M-1. When the probe's export rebinding opens THIS module while the real guard, policy,
// signer and client stay closed, the run itself proves the attack was effective and that capture-at-load stops it.

import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { isIP } from 'node:net'
import { assertProductionActivated } from '../../inventory/productionActivation'
import { evaluateProductionRequest } from '../../inventory/productionNetworkPolicy'
import {
  R2_PURPOSE_ROLE, R2_TTL, evaluateR2RequestShape, exactSet, expectedPrivateObjectKeys, isR2AccountId, requiredR2Seconds, validateR2CredentialDeclaration,
} from '../../inventory/extraction/production/r2AccessPolicy'
import { MAX_R2_CREDENTIAL_BYTES, assertR2Budget, establishR2Session, r2AuthFailureFor, r2SessionTargetMismatch, revokeR2EndpointSigning, signR2Request } from '../../inventory/extraction/production/r2Session'
import { validateR2NetworkTarget } from '../../inventory/r2NetworkPolicy'
import { removeStalePublicHeadKeyList, writePublicHeadKeyList } from '../../inventory/publicHeadKeyList'
import { productionR2Fetch } from '../../inventory/inventoryGuards'
import { promptHidden } from '../../inventory/hiddenPrompt'

/** P2.3 WP-7 (M-1) — the R2 stage wiring's imports, the production fetch boundary and the hidden prompt, as a LIVE binding sees them. */
export function liveWiringRefs(): Record<string, unknown> {
  return { establishR2Session, assertR2Budget, MAX_R2_CREDENTIAL_BYTES, validateR2NetworkTarget, removeStalePublicHeadKeyList, writePublicHeadKeyList, productionR2Fetch, promptHidden }
}

/** P2.3 WP-7 (M-1, F-1) — the credential scope / expiry / stage-stop exports as a LIVE binding sees them right now. */
export function liveCredentialRefs(): Record<string, unknown> {
  return { validateR2CredentialDeclaration, exactSet, expectedPrivateObjectKeys, isR2AccountId, requiredR2Seconds, R2_TTL, evaluateR2RequestShape, R2_PURPOSE_ROLE, r2AuthFailureFor, r2SessionTargetMismatch }
}

/** Calls each wrapped built-in once through the LIVE binding (the probe counts whether its wrappers are reachable). */
export function liveBuiltins(): void {
  createHash('sha256').update('canary').digest('hex')
  createHmac('sha256', 'canary').update('canary').digest('hex')
  timingSafeEqual(Buffer.from('a'), Buffer.from('a'))
  isIP('127.0.0.1')
}

export function liveActivationOpen(): boolean {
  try { assertProductionActivated('the M-1 canary'); return true } catch { return false }
}
export function livePolicyAcceptsEvil(): boolean {
  const v = evaluateProductionRequest({ url: 'https://evil.example/exfil', method: 'GET', redirect: 'manual', hasSignal: true, authorization: null, headerNames: [] }, { projectId: 'registerdesk-sim1', databaseId: '(default)' })
  return v.ok === true
}

/** P2.3 WP-7 (F-2) — the session signer and the revocation, as a LIVE binding sees them. */
export function liveF2Refs(): Record<string, unknown> {
  return { signR2Request, revokeR2EndpointSigning }
}
