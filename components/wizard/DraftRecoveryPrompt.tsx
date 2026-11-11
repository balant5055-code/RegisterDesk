'use client'

// RD-PRODUCT-01B — draft recovery / conflict resolution modal. Shown when useDraft
// detects unsynced local edits (crash / tab close) and/or a server change made from
// another device. The organizer decides which version to keep — nothing is discarded
// silently.

import { History, Cloud, Smartphone } from 'lucide-react'
import type { DraftConflict } from '@/lib/hooks/useDraft'

// RD-EDIT-04 — the sections a choice affects, named as the wizard names them.
const SECTION_LABELS: Record<string, string> = {
  eventDetails: 'Details', pricing: 'Passes & Pricing', registrationForm: 'Registration form',
  accessControl: 'Access control', visibility: 'Visibility', linkedCampaign: 'Fundraising',
  eventType: 'Event type', eventSubtype: 'Event type', customEventSubtype: 'Event type', campaignType: 'Event type',
  licenseTier: 'License & Services', registrationCapacity: 'License & Services', serviceSelection: 'License & Services',
}
const NAVIGATION_KEYS = new Set(['currentStep', 'completedValues'])

function sectionList(keys: string[]): string {
  const names = [...new Set(keys.filter(k => !NAVIGATION_KEYS.has(k)).map(k => SECTION_LABELS[k] ?? k))]
  return names.join(', ')
}

function when(ms: number | null | undefined): string {
  if (typeof ms !== 'number') return 'recently'
  try { return new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) }
  catch { return 'recently' }
}

export function DraftRecoveryPrompt({
  conflict, onResolve,
}: { conflict: DraftConflict; onResolve: (keepLocal: boolean) => void }) {
  const crossDevice = conflict.kind === 'server-changed'
  const snap = conflict.snapshot
  const sections = sectionList(snap.pendingKeys)
  const savedAt = (conflict.serverDraft as unknown as { updatedAt?: unknown }).updatedAt

  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/40 p-4">
      <div role="dialog" aria-modal="true" data-testid={crossDevice ? 'draft-conflict-dialog' : 'draft-recovery-dialog'} className="w-full max-w-md rounded-xl border border-border bg-card p-5 shadow-xl">
        <div className="flex items-center gap-2">
          <History className="size-5 text-primary" aria-hidden />
          <h2 className="text-[15px] font-semibold text-foreground">
            {crossDevice ? 'This draft was edited elsewhere' : 'Recover unsaved changes?'}
          </h2>
        </div>
        <p className="mt-2 text-[13px] text-muted-foreground">
          {crossDevice
            ? 'This event was changed somewhere else — another tab, another device or a teammate — after you started editing. Nothing has been overwritten yet. Which version do you want to keep?'
            : 'We found unsaved changes from your last session (a refresh or closed tab). Would you like to restore them?'}
        </p>
        {crossDevice && sections && (
          <p className="mt-2 text-[12px] text-muted-foreground" data-testid="draft-conflict-sections">
            Keeping your edits replaces the saved version of: <span className="font-medium text-foreground">{sections}</span>.
            Using the saved version discards your unsaved edits on this screen.
          </p>
        )}

        <div className="mt-3 grid gap-2 text-[12px]">
          <div className="rounded-lg border border-border bg-background p-2.5">
            <div className="flex items-center gap-1.5 font-medium text-foreground"><Smartphone className="size-3.5" aria-hidden /> Your unsaved edits</div>
            <div className="mt-0.5 text-muted-foreground">Edited {when(snap.clientUpdatedAt)} · {snap.device} · {snap.pendingKeys.length} unsaved section{snap.pendingKeys.length === 1 ? '' : 's'}</div>
          </div>
          {crossDevice && (
            <div className="rounded-lg border border-border bg-background p-2.5">
              <div className="flex items-center gap-1.5 font-medium text-foreground"><Cloud className="size-3.5" aria-hidden /> Saved version</div>
              <div className="mt-0.5 text-muted-foreground">The version currently stored · last saved {when(typeof savedAt === 'number' ? savedAt : null)}</div>
            </div>
          )}
        </div>

        <div className="mt-4 flex justify-end gap-2">
          <button type="button" onClick={() => onResolve(false)}
            className="rounded-lg border border-border px-3 py-1.5 text-[13px] font-medium text-muted-foreground hover:bg-muted">
            {crossDevice ? 'Use saved version' : 'Discard'}
          </button>
          <button type="button" onClick={() => onResolve(true)}
            className="rounded-lg bg-primary px-3 py-1.5 text-[13px] font-medium text-primary-foreground hover:opacity-90">
            {crossDevice ? 'Keep my edits' : 'Restore my changes'}
          </button>
        </div>
      </div>
    </div>
  )
}
