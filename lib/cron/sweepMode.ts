// F-08 · the ONE parser for every recovery-sweep mode switch (SERVICE_ORDER_SWEEP_MODE, LICENCE_ACTIVATION_SWEEP_MODE,
// WALLET_TOPUP_SWEEP_MODE). Pure.
//
// Enforcing is an explicit deployment decision: only the value `enforce`, after trimming surrounding whitespace and
// lower-casing, enforces. Everything else — unset, empty, `report`, `true`, `1`, `yes`, `on`, `enforced`, a quoted
// "enforce", a value with an inline comment — is report mode. So the three switches can no longer disagree about a
// value an operator typed as `ENFORCE` or pasted with a trailing newline.

export type SweepMode = 'report' | 'enforce'

export function parseSweepMode(raw: unknown): SweepMode {
  return typeof raw === 'string' && raw.trim().toLowerCase() === 'enforce' ? 'enforce' : 'report'
}
