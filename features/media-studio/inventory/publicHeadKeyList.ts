// P2.3 WP-7 (F-1) — the PUBLIC HEAD KEY LIST: the exact approved public object keys a completed R2 listing discovered,
// written beside the dataset output so the owner's minting tool (W7-c, separate approval) can mint credential B for them.
// It holds ONLY those keys (no credential, token, id or other dataset content). B itself is still verified against the
// run's exact keys (r2Session.installPublicHead), so a stale or edited list can only make B be refused — never widen it.
//
//   <output>.public-head-keys.json  =  JSON.stringify(sortedUniqueKeys, null, 1) + "\n"   (UTF-8)
//   sha256 = SHA-256 of exactly those bytes (printed for the operator / minting tool to compare).
//
// Safety:
//   • the path is derived from the dataset output path and RE-VALIDATED with checkOutputPath (mustNotExist: false)
//     immediately before every removal and write (repository / worktree / source tree / system / sensitive directories
//     refused; the directory is resolved to its real path);
//   • an existing entry that is a symbolic link, junction, directory or any other non-regular file is REFUSED (never
//     followed, never replaced); only a regular file is removed or replaced;
//   • every new R2 run REMOVES the previous list first (removeStalePublicHeadKeyList), so no earlier key survives a
//     failed or empty run;
//   • new contents go to an exclusive temporary file in the same directory (flag 'wx', mode 0600, fsync), checked, then
//     RENAMED into place (a rename replaces the directory entry atomically and never follows a link): the list is either
//     absent or complete — never partial;
//   • a temporary file is always removed on failure, cancellation, or by cleanupPublicHeadKeyListTemps() (the CLI's
//     signal / exit handlers).
// Permissions: on POSIX the file is created 0600 and its mode is verified (group/other bits refused). On Windows the
// mode argument is IGNORED by Node.js; the file inherits the ACL of its directory — use the dedicated, owner-only output
// directory the key-custody runbook prescribes. Nothing here claims 0600 is enforced on Windows.

import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { classifyPublicObjectKey } from '@/features/platform-storage/utils/publicObjects'
import { assertSafeKey } from '@/features/platform-storage/utils/paths'
import { checkOutputPath } from './outputPathPolicy'

export class PublicHeadKeyListError extends Error {
  constructor(message: string) { super(message); this.name = 'PublicHeadKeyListError' }
}

/** The file system calls used (injectable for tests of failures and interruptions). */
export interface KeyListIo {
  lstatSync: typeof fs.lstatSync
  unlinkSync: typeof fs.unlinkSync
  openSync: typeof fs.openSync
  writeSync: (fd: number, buf: Uint8Array) => number
  fsyncSync: typeof fs.fsyncSync
  fstatSync: typeof fs.fstatSync
  closeSync: typeof fs.closeSync
  renameSync: typeof fs.renameSync
}
const nodeIo: KeyListIo = {
  lstatSync: fs.lstatSync, unlinkSync: fs.unlinkSync, openSync: fs.openSync, writeSync: (fd, buf) => fs.writeSync(fd, buf),
  fsyncSync: fs.fsyncSync, fstatSync: fs.fstatSync, closeSync: fs.closeSync, renameSync: fs.renameSync,
}

const temps = new Set<string>()
/** Temporary key-list files not yet renamed or removed (for the CLI's signal and exit handlers). */
export const pendingPublicHeadKeyListTemps = (): string[] => [...temps]
/** Removes every pending temporary key-list file. Returns how many were removed. Never throws. */
export function cleanupPublicHeadKeyListTemps(io: Pick<KeyListIo, 'unlinkSync'> = nodeIo): number {
  let n = 0
  for (const t of [...temps]) { try { io.unlinkSync(t); n++ } catch { /* already gone */ } temps.delete(t) }
  return n
}

/** <output>.json → <output>.public-head-keys.json (the output path policy already requires the .json suffix). */
export function publicHeadKeyListPath(outputPath: string): string {
  if (!/\.json$/i.test(outputPath)) throw new PublicHeadKeyListError('the dataset output path must end in .json')
  return outputPath.replace(/\.json$/i, '.public-head-keys.json')
}

/** Re-validates the list path (directory policy; the entry may exist). Returns the real-directory path. */
function checkedPath(outputPath: string, repoRoot: string): string {
  const r = checkOutputPath(publicHeadKeyListPath(outputPath), { repoRoot, mustNotExist: false })
  if (!r.ok) throw new PublicHeadKeyListError(`the public HEAD key list path is refused — ${r.error}`)
  return r.path
}

/** 'absent' | 'file' — anything else (link, junction, directory, device…) is refused, never followed. */
function entryKind(file: string, io: KeyListIo): 'absent' | 'file' {
  let st: fs.Stats
  try { st = io.lstatSync(file) } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return 'absent'
    throw new PublicHeadKeyListError('the public HEAD key list path cannot be inspected')
  }
  if (st.isSymbolicLink()) throw new PublicHeadKeyListError('the public HEAD key list path is a symbolic link or junction; it is never followed — remove it')
  if (!st.isFile()) throw new PublicHeadKeyListError('the public HEAD key list path exists but is not a regular file — remove it')
  return 'file'
}

/**
 * Before EVERY new R2 run: removes a previous key list (a regular file only), so no earlier key survives a failed or empty
 * run. Returns whether a file was removed. A link or non-regular entry is refused.
 */
export function removeStalePublicHeadKeyList(outputPath: string, ctx: { repoRoot: string; io?: Partial<KeyListIo> }): boolean {
  const io = { ...nodeIo, ...ctx.io }
  const file = checkedPath(outputPath, ctx.repoRoot)
  if (entryKind(file, io) === 'absent') return false
  try { io.unlinkSync(file) } catch { throw new PublicHeadKeyListError('the previous public HEAD key list could not be removed') }
  return true
}

/** The exact bytes of the list for these keys: sorted, unique, approved photo keys only (refused otherwise). */
export function publicHeadKeyListBytes(keys: readonly string[]): Buffer {
  if (!Array.isArray(keys) || keys.length === 0) throw new PublicHeadKeyListError('the public HEAD key list must hold at least one key')
  for (const k of keys) {
    let ok = typeof k === 'string'
    if (ok) { try { assertSafeKey(k) } catch { ok = false } }
    if (!ok || !classifyPublicObjectKey(k).ok) throw new PublicHeadKeyListError('the public HEAD key list may hold approved photo medium/thumbnail keys only')
  }
  const sorted = [...new Set(keys)].sort()
  if (sorted.length !== keys.length) throw new PublicHeadKeyListError('the public HEAD key list repeats a key')
  return Buffer.from(`${JSON.stringify(sorted, null, 1)}\n`, 'utf8')
}

/**
 * Writes the list atomically (exclusive 0600 temp file in the same directory → fsync → verify → rename). Re-validates the
 * path immediately before writing; refuses a link / non-regular entry; observes `signal` before every step. On any
 * failure or cancellation the temporary file is removed and the previous state is unchanged.
 */
export function writePublicHeadKeyList(outputPath: string, keys: readonly string[], ctx: { repoRoot: string; signal?: AbortSignal; io?: Partial<KeyListIo> }): { path: string; sha256: string; count: number } {
  const io = { ...nodeIo, ...ctx.io }
  const cancelled = () => { if (ctx.signal?.aborted) throw new PublicHeadKeyListError('the public HEAD key list was not written: the run was interrupted') }
  const bytes = publicHeadKeyListBytes(keys)
  cancelled()
  const file = checkedPath(outputPath, ctx.repoRoot)
  entryKind(file, io)                                                             // refuse a link before creating anything
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.partial-${process.pid}-${randomBytes(6).toString('hex')}`)
  temps.add(tmp)
  let fd: number | null = null
  try {
    fd = io.openSync(tmp, 'wx', 0o600)
    let off = 0
    while (off < bytes.length) {
      cancelled()
      const n = io.writeSync(fd, bytes.subarray(off))
      if (!Number.isInteger(n) || n <= 0) throw new PublicHeadKeyListError('the public HEAD key list could not be written')
      off += n
    }
    io.fsyncSync(fd)
    const st = io.fstatSync(fd)
    if (!st.isFile() || st.size !== bytes.length) throw new PublicHeadKeyListError('the public HEAD key list was not written completely')
    if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) throw new PublicHeadKeyListError('the public HEAD key list is readable by group or others')
    io.closeSync(fd); fd = null
    cancelled()
    entryKind(file, io)                                                           // still no link at the target
    io.renameSync(tmp, file)
    temps.delete(tmp)
  } catch (e) {
    if (fd !== null) { try { io.closeSync(fd) } catch { /* closing anyway */ } }
    try { io.unlinkSync(tmp) } catch { /* not created */ }
    temps.delete(tmp)
    if (e instanceof PublicHeadKeyListError) throw e
    throw new PublicHeadKeyListError('the public HEAD key list could not be written')
  }
  return { path: file, sha256: createHash('sha256').update(bytes).digest('hex'), count: keys.length }
}
