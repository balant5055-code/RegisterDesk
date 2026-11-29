// P2.3 WP-7 (M-2) — the production-lock error, in a module with NO imports, so the activation policy
// (productionActivation.ts) and the network guard (inventoryGuards.ts) can both depend on it without an import cycle.
// firestoreProductionAdapter.ts re-exports this SAME class, so every existing import and instanceof check is unchanged.

export class AdapterNotApprovedError extends Error {
  constructor(what: string) { super(`${what} is a non-executable design placeholder and has not been approved (RD-STORAGE-08)`); this.name = 'AdapterNotApprovedError' }
}
