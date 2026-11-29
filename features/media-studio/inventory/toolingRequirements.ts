// RD-STORAGE Commit 1 — requirements shared by every inventory and reconciliation tool. PURE: no imports, no
// environment reads, no side effects, so even the most restricted entry points (the reconcile CLI loads nothing but
// node built-ins and its preflight before checking the environment) can use it.

/**
 * The minimum Node.js for the inventory tooling. Layer 2 of the module guard (module.registerHooks) exists only from
 * Node 22.15; on older Node the guard used to install WITHOUT that layer. It now refuses instead. The application
 * itself is unaffected (package.json "engines" is unchanged — Vercel reads it for the deployed app).
 */
export const INVENTORY_MIN_NODE = '22.15.0'

/** Whether `version` (default: this process) meets INVENTORY_MIN_NODE. Numeric, per component. */
export function inventoryNodeSupported(version: string = process.versions.node): boolean {
  const [a, b, c] = version.replace(/^v/, '').split('.').map(n => Number.parseInt(n, 10))
  const [ma, mb, mc] = INVENTORY_MIN_NODE.split('.').map(Number)
  if (![a, b, c].every(Number.isFinite)) return false
  return a !== ma ? a > ma : b !== mb ? b > mb : c >= mc
}

/**
 * The ONLY Firestore projects the inventory and reconciliation tooling may import into, reset or scan: a DEDICATED
 * demo project `demo-rdinv-<name>`. Never `demo-registerdesk` — that is the shared development emulator, and the
 * inventory collections (events, mediaGalleries, mediaAssets, mediaSettings, system) are the application's own
 * collections there, so an import or reset would overwrite or delete real development data.
 */
export const DEDICATED_INVENTORY_PROJECT_PREFIX = 'demo-rdinv-'
export function isDedicatedInventoryProject(v: unknown): v is string {
  return typeof v === 'string' && /^demo-rdinv-[a-z0-9][a-z0-9-]{0,30}$/.test(v)
}
export const DEDICATED_PROJECT_REFUSAL = 'the project must be a dedicated inventory emulator project ("demo-rdinv-…"); the shared development project demo-registerdesk is never used'
