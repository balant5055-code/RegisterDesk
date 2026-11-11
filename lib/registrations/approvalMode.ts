// RD-B4 Task 6 · the approval policy for a NEW registration — PURE.
//
// The same rule /submit (free) has always applied, now shared so the PAID path follows it too:
// `accessControl.confirmationMode` (set in Step 3, always written) is canonical; a stale or missing
// one falls back to `registrationForm.registrationRules.approvalMode`; otherwise 'auto'.

export type ApprovalMode = 'auto' | 'manual'

export function resolveApprovalMode(event: { accessControl?: unknown; registrationForm?: unknown } | null | undefined): ApprovalMode {
  const ac = event?.accessControl as { confirmationMode?: unknown } | null | undefined
  if (ac?.confirmationMode === 'manual' || ac?.confirmationMode === 'auto') return ac.confirmationMode
  const rules = (event?.registrationForm as { registrationRules?: { approvalMode?: unknown } } | null | undefined)?.registrationRules
  return rules?.approvalMode === 'manual' ? 'manual' : 'auto'
}
