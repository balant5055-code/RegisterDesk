// P2.3 WP-3 (decision W3-c) — the SECOND production lock.
//
// Lock 1: every production factory and production target throws AdapterNotApprovedError (WP-1, WP-2).
// Lock 2: this reviewed constant. Every production entry point ALSO calls assertProductionActivated(). Turning
// production on therefore needs BOTH a change to the entry point AND flipping `approved` here. Under D11 this tooling
// is committed in TWO reviewed commits: Commit 1 (the inventory baseline, production still locked — this file stays
// `approved: false`) and a separate, separately approved Commit 2 (activation), whose hash is recorded in the run log
// (go/no-go G-3) and whose `approvalRef` points to the written owner approval. Nothing reads an environment variable,
// a file or a CLI flag here: production can never be selected at run time.

import { AdapterNotApprovedError } from './adapterErrors'

export const PRODUCTION_ACTIVATION = Object.freeze({
  approved: false as boolean,
  /** The WP-12 approval reference (e.g. the reviewed commit) once approved; null while blocked. */
  approvalRef: null as string | null,
})

/** Still an AdapterNotApprovedError, so every existing refusal path and test keeps its meaning. */
export class ProductionNotActivatedError extends AdapterNotApprovedError {
  constructor(what: string) {
    super(what)
    this.name = 'ProductionNotActivatedError'
    this.message = `${what} is not activated: production execution has not been approved (WP-12; PRODUCTION_ACTIVATION.approved is false)`
  }
}

export function assertProductionActivated(what: string): void {
  if (PRODUCTION_ACTIVATION.approved !== true || typeof PRODUCTION_ACTIVATION.approvalRef !== 'string' || PRODUCTION_ACTIVATION.approvalRef === '') {
    throw new ProductionNotActivatedError(what)
  }
}
