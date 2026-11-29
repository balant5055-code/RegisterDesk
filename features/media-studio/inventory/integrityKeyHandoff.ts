// P2.3 Phase A · A3 — in-memory hand-over of the integrity key from the CALLING WORKFLOW to an inventory
// CLI, over the Node IPC channel the parent opened when it spawned the CLI. Nothing else:
//   • never argv, never an environment variable, never stdin, never a file (dataset, checkpoint or other);
//   • the CLI asks once, receives once, then closes the channel;
//   • a CLI started without an IPC channel refuses (interactive key entry is P2.3 A4, not implemented here).
// Messages and errors never contain key material.
//
// KNOWN LIMITATION (P2.3 A3.1) — key copies in memory. The key crosses the IPC channel as a base64 STRING
// inside a JSON message. JavaScript strings are immutable and garbage-collected: the parent's base64 copy,
// the serialized message, and the child's decoded message object (and its `key` string) cannot be
// overwritten and stay in process memory until the engine reclaims and reuses that memory — which no API
// controls. What IS done: the decoded Buffer is zero-filled after it is copied into the key's Uint8Array,
// and a rejected key is zero-filled. Nothing here claims the key is erased from memory; the protection
// relies on the inventory processes being short-lived, local, unprivileged-to-others and never dumped.
// The key is never written to argv, the environment, a file, a log line, an error message or an artefact.

import type { ChildProcess } from 'node:child_process'
import { assertIntegrityKey } from './integrity'

export const KEY_REQUEST_TYPE = 'registerdesk.integrityKeyRequest' as const
export const KEY_MESSAGE_TYPE = 'registerdesk.integrityKey' as const
const DEFAULT_TIMEOUT_MS = 15_000

export class IntegrityKeyHandoffError extends Error {
  constructor(message: string) { super(message); this.name = 'IntegrityKeyHandoffError' }
}

/** Child side: request the key from the parent and wait for it (once). */
export function receiveIntegrityKey(opts: { timeoutMs?: number } = {}): Promise<Uint8Array> {
  if (typeof process.send !== 'function' || !process.connected) {
    return Promise.reject(new IntegrityKeyHandoffError('no in-memory key channel — the integrity key must be handed over by the calling workflow (it is never read from arguments, the environment or files)'))
  }
  return new Promise<Uint8Array>((resolve, reject) => {
    const finish = (err: Error | null, key?: Uint8Array) => {
      clearTimeout(timer)
      process.off('message', onMessage)
      if (process.connected) process.disconnect()
      if (err) reject(err); else resolve(key!)
    }
    const onMessage = (m: unknown) => {
      const msg = m as { type?: unknown; version?: unknown; key?: unknown } | null
      if (!msg || msg.type !== KEY_MESSAGE_TYPE || msg.version !== 1 || typeof msg.key !== 'string') return finish(new IntegrityKeyHandoffError('unexpected message on the key channel'))
      const buf = Buffer.from(msg.key, 'base64')
      if (buf.length === 0 || buf.toString('base64') !== msg.key) { buf.fill(0); return finish(new IntegrityKeyHandoffError('the handed-over integrity key is not valid base64')) }
      const key = new Uint8Array(buf)
      buf.fill(0)
      try { assertIntegrityKey(key) } catch (e) { key.fill(0); return finish(e as Error) }
      finish(null, key)
    }
    const timer = setTimeout(() => finish(new IntegrityKeyHandoffError('the calling workflow did not hand over the integrity key in time')), opts.timeoutMs ?? DEFAULT_TIMEOUT_MS)
    process.on('message', onMessage)
    process.send!({ type: KEY_REQUEST_TYPE, version: 1 })
  })
}

/** Parent side: answer the child's single key request with `key`. The child must be spawned with an 'ipc' stdio slot. */
export function serveIntegrityKey(child: ChildProcess, key: Uint8Array): void {
  assertIntegrityKey(key)
  let served = false
  child.on('message', (m: unknown) => {
    const msg = m as { type?: unknown } | null
    if (served || !msg || msg.type !== KEY_REQUEST_TYPE || !child.connected) return
    served = true
    child.send({ type: KEY_MESSAGE_TYPE, version: 1, key: Buffer.from(key).toString('base64') })
  })
}
