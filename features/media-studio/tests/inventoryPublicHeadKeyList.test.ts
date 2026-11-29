// P2.3 WP-7 (F-1) — the public HEAD key list beside the dataset output.
//
//   • only approved public photo keys; sorted, unique, deterministic bytes; SHA-256 over exactly those bytes
//   • the path is re-validated (repository, source tree, missing directory, non-.json refused)
//   • a link / junction / directory at the path is refused and never followed or replaced; a hard link is replaced as an
//     entry (the linked file is untouched)
//   • every new run removes the previous list (no stale keys after a failed or empty run)
//   • atomic: exclusive 0600 temporary file → fsync → rename; failures, short writes, interruptions and a signal-handler
//     cleanup leave no temporary file and never a partial list; the previous state is unchanged
//   • POSIX: mode 0600 verified. Windows: Node ignores the mode (ACL inheritance) — asserted only where supported.
// Real files in a dedicated temporary directory outside the repository. No network, no credential.

import { afterAll, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  PublicHeadKeyListError, cleanupPublicHeadKeyListTemps, pendingPublicHeadKeyListTemps, publicHeadKeyListBytes, publicHeadKeyListPath,
  removeStalePublicHeadKeyList, writePublicHeadKeyList, type KeyListIo,
} from '@/features/media-studio/inventory/publicHeadKeyList'

const repo = process.cwd()
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-f1-'))
afterAll(() => { fs.rmSync(root, { recursive: true, force: true }) })
let n = 0
const freshDir = () => { const d = path.join(root, `run${++n}`); fs.mkdirSync(d); return d }
const out = (dir: string) => path.join(dir, 'inventory-dataset.json')
const listPath = (dir: string) => path.join(dir, 'inventory-dataset.public-head-keys.json')
const K = (i: number, r = 'medium') => `events/race-a-Ab12/photos/${r}/${String(i).padStart(8, '0')}-c4c4-4c4c-8c4c-4c4c4c4c4c4c.jpg`
const KEYS = [K(3), K(1), K(2, 'thumbnail')]
const SORTED = [...KEYS].sort()
const tempsIn = (dir: string) => fs.readdirSync(dir).filter(f => f.includes('.partial-'))
const canSymlinkFiles = (() => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-f1-probe-'))
  try { fs.writeFileSync(path.join(d, 't'), 'x'); fs.symlinkSync(path.join(d, 't'), path.join(d, 'l'), 'file'); return true } catch { return false } finally { fs.rmSync(d, { recursive: true, force: true }) }
})()
const write = (dir: string, keys: readonly string[] = KEYS, extra: { signal?: AbortSignal; io?: Partial<KeyListIo> } = {}) => writePublicHeadKeyList(out(dir), keys, { repoRoot: repo, ...extra })

describe('F-1 · contents: only the intended keys; deterministic bytes and hash', () => {
  it('writes sorted, unique keys as JSON lines; the SHA-256 is over exactly the bytes written', () => {
    const dir = freshDir()
    const r = write(dir)
    expect(r).toMatchObject({ path: listPath(dir), count: 3 })
    const bytes = fs.readFileSync(r.path)
    expect(bytes.toString('utf8')).toBe(`${JSON.stringify(SORTED, null, 1)}\n`)
    expect(JSON.parse(bytes.toString('utf8'))).toEqual(SORTED)
    expect(r.sha256).toBe(createHash('sha256').update(bytes).digest('hex'))
    // any input order → identical bytes and hash
    const dir2 = freshDir()
    expect(write(dir2, [...KEYS].reverse()).sha256).toBe(r.sha256)
    expect(publicHeadKeyListBytes(KEYS).equals(bytes)).toBe(true)
    expect(tempsIn(dir)).toEqual([])
  })
  it.each([
    ['an empty list', [], /at least one key/],
    ['an original', [K(1), 'events/race-a-Ab12/photos/original/00000001-c4c4-4c4c-8c4c-4c4c4c4c4c4c.jpg'], /approved photo/],
    ['a non-photo object', ['certificates/c1.pdf'], /approved photo/],
    ['an unsafe key', ['events/../x.jpg'], /approved photo/],
    ['a nested stray', ['events/race-a-Ab12/photos/medium/nested/x.jpg'], /approved photo/],
    ['a repeated key', [K(1), K(1)], /repeats a key/],
    ['a non-string', [K(1), 7 as unknown as string], /approved photo/],
  ] as const)('refuses %s — and writes nothing', (_l, keys, msg) => {
    const dir = freshDir()
    expect(() => write(dir, keys as readonly string[])).toThrow(msg)
    expect(fs.readdirSync(dir)).toEqual([])
  })
  it('the list holds keys only: no credential-like field, nothing beyond the key strings', () => {
    const dir = freshDir()
    const parsed = JSON.parse(fs.readFileSync(write(dir).path, 'utf8'))
    expect(Array.isArray(parsed)).toBe(true)
    expect(parsed.every((k: unknown) => typeof k === 'string' && /^events\/[^/]+\/photos\/(medium|thumbnail)\/[^/]+\.jpg$/.test(k as string))).toBe(true)
  })
})

describe('F-1 · the path is re-validated and never redirected', () => {
  it('derives the sibling path and refuses a non-.json output', () => {
    expect(publicHeadKeyListPath('/x/inventory-dataset.json')).toBe('/x/inventory-dataset.public-head-keys.json')
    expect(publicHeadKeyListPath('C:\\x\\a.JSON')).toBe('C:\\x\\a.public-head-keys.json')
    expect(() => publicHeadKeyListPath('/x/a.txt')).toThrow(PublicHeadKeyListError)
  })
  it('refuses the repository, a source tree, a missing directory and a non-.json output (removal and write alike)', () => {
    const src = freshDir(); fs.writeFileSync(path.join(src, 'package.json'), '{}')
    const nested = path.join(src, 'out'); fs.mkdirSync(nested)
    const cases: Array<[string, RegExp]> = [
      [path.join(repo, 'a-f1.json'), /inside the repository/],
      [path.join(nested, 'a.json'), /source tree/],
      [path.join(root, 'missing-dir', 'a.json'), /parent directory does not exist/],
      [path.join(freshDir(), 'a.txt'), /must end in \.json/],
    ]
    for (const [o, msg] of cases) {
      expect(() => writePublicHeadKeyList(o, KEYS, { repoRoot: repo }), o).toThrow(msg)
      expect(() => removeStalePublicHeadKeyList(o, { repoRoot: repo }), o).toThrow(msg)
    }
    expect(fs.existsSync(path.join(repo, 'a-f1.public-head-keys.json'))).toBe(false)
    expect(fs.readdirSync(nested)).toEqual([])
  })
  it('a JUNCTION / link at the list path is refused — never followed, never replaced; its target is untouched', () => {
    const dir = freshDir()
    const target = freshDir(); fs.writeFileSync(path.join(target, 'precious.txt'), 'keep')
    fs.symlinkSync(target, listPath(dir), 'junction')
    expect(() => write(dir)).toThrow(/symbolic link or junction/)
    expect(() => removeStalePublicHeadKeyList(out(dir), { repoRoot: repo })).toThrow(/symbolic link or junction/)
    expect(fs.lstatSync(listPath(dir)).isSymbolicLink()).toBe(true)
    expect(fs.readdirSync(target)).toEqual(['precious.txt'])
    expect(fs.readFileSync(path.join(target, 'precious.txt'), 'utf8')).toBe('keep')
    expect(tempsIn(dir)).toEqual([])
  })
  it.runIf(canSymlinkFiles)('a FILE symlink at the list path is refused; the linked file is untouched (where the OS allows file symlinks)', () => {
    const dir = freshDir()
    const victim = path.join(freshDir(), 'victim.json'); fs.writeFileSync(victim, 'original')
    fs.symlinkSync(victim, listPath(dir), 'file')
    expect(() => write(dir)).toThrow(/symbolic link or junction/)
    expect(() => removeStalePublicHeadKeyList(out(dir), { repoRoot: repo })).toThrow(/symbolic link or junction/)
    expect(fs.readFileSync(victim, 'utf8')).toBe('original')
  })
  it('a directory at the list path is refused', () => {
    const dir = freshDir(); fs.mkdirSync(listPath(dir))
    expect(() => write(dir)).toThrow(/not a regular file/)
    expect(() => removeStalePublicHeadKeyList(out(dir), { repoRoot: repo })).toThrow(/not a regular file/)
  })
  it('a HARD link at the list path is replaced as an entry: the other name keeps its old content', () => {
    const dir = freshDir()
    const other = path.join(dir, 'other.json'); fs.writeFileSync(other, 'old content')
    fs.linkSync(other, listPath(dir))
    write(dir)
    expect(fs.readFileSync(other, 'utf8')).toBe('old content')
    expect(JSON.parse(fs.readFileSync(listPath(dir), 'utf8'))).toEqual(SORTED)
  })
})

describe('F-1 · replacement, stale lists and permissions', () => {
  it('every new run removes the previous list; a failed or empty run leaves NO earlier key behind', () => {
    const dir = freshDir()
    write(dir, [K(9)])                                                          // run 1 (its own keys)
    expect(removeStalePublicHeadKeyList(out(dir), { repoRoot: repo })).toBe(true)    // run 2 starts
    expect(fs.existsSync(listPath(dir))).toBe(false)                            // run 2 then fails / finds no keys: nothing stale
    expect(removeStalePublicHeadKeyList(out(dir), { repoRoot: repo })).toBe(false)   // absent: nothing to do
  })
  it('an existing regular list is replaced atomically with the new contents only', () => {
    const dir = freshDir()
    fs.writeFileSync(listPath(dir), JSON.stringify([K(7)]))
    write(dir)
    expect(JSON.parse(fs.readFileSync(listPath(dir), 'utf8'))).toEqual(SORTED)
    expect(fs.readdirSync(dir).sort()).toEqual(['inventory-dataset.public-head-keys.json'])
  })
  it('opens an EXCLUSIVE temporary file in the same directory with mode 0600, then renames it into place', () => {
    const dir = freshDir()
    const seen: Array<{ file: string; flags: unknown; mode: unknown }> = []
    const renames: Array<[string, string]> = []
    write(dir, KEYS, { io: {
      openSync: ((f: fs.PathLike, flags: unknown, mode: unknown) => { seen.push({ file: String(f), flags, mode }); return fs.openSync(f, flags as string, mode as number) }) as KeyListIo['openSync'],
      renameSync: ((a: fs.PathLike, b: fs.PathLike) => { renames.push([String(a), String(b)]); fs.renameSync(a, b) }) as KeyListIo['renameSync'],
    } })
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({ flags: 'wx', mode: 0o600 })
    expect(path.dirname(seen[0].file)).toBe(fs.realpathSync.native(dir))
    expect(path.basename(seen[0].file)).toMatch(/^\.inventory-dataset\.public-head-keys\.json\.partial-\d+-[0-9a-f]{12}$/)
    expect(renames).toEqual([[seen[0].file, listPath(fs.realpathSync.native(dir))]])
  })
  it.runIf(process.platform !== 'win32')('POSIX: the list is created 0600 even when a previous list was world-readable', () => {
    const dir = freshDir()
    fs.writeFileSync(listPath(dir), '[]'); fs.chmodSync(listPath(dir), 0o644)
    write(dir)
    expect(fs.statSync(listPath(dir)).mode & 0o777).toBe(0o600)
  })
  it.runIf(process.platform === 'win32')('Windows: the mode is not enforced by Node (ACL inheritance) — only the atomic, exclusive write is asserted', () => {
    const dir = freshDir()
    write(dir)
    expect(fs.statSync(listPath(dir)).isFile()).toBe(true)
  })
})

describe('F-1 · failures and interruptions leave no partial list and no temporary file', () => {
  const failing = (where: keyof KeyListIo): Partial<KeyListIo> => ({ [where]: () => { throw Object.assign(new Error('disk failure'), { code: 'EIO' }) } })
  it.each(['openSync', 'writeSync', 'fsyncSync', 'fstatSync', 'renameSync'] as const)('a failure in %s: refused; no temp file; the previous list is unchanged', where => {
    const dir = freshDir()
    fs.writeFileSync(listPath(dir), 'previous')
    expect(() => write(dir, KEYS, { io: failing(where) })).toThrow(PublicHeadKeyListError)
    expect(fs.readFileSync(listPath(dir), 'utf8')).toBe('previous')
    expect(tempsIn(dir)).toEqual([])
    expect(pendingPublicHeadKeyListTemps()).toEqual([])
  })
  it('short writes are completed (never a truncated list)', () => {
    const dir = freshDir()
    write(dir, KEYS, { io: { writeSync: (fd, buf) => fs.writeSync(fd, buf.subarray(0, Math.min(7, buf.length))) } })
    expect(JSON.parse(fs.readFileSync(listPath(dir), 'utf8'))).toEqual(SORTED)
  })
  it('a write that makes no progress is refused', () => {
    const dir = freshDir()
    expect(() => write(dir, KEYS, { io: { writeSync: () => 0 } })).toThrow(/could not be written/)
    expect(fs.readdirSync(dir)).toEqual([])
  })
  it('interrupted BEFORE writing: nothing is created', () => {
    const dir = freshDir()
    const c = new AbortController(); c.abort()
    expect(() => write(dir, KEYS, { signal: c.signal })).toThrow(/interrupted/)
    expect(fs.readdirSync(dir)).toEqual([])
  })
  it('interrupted DURING the write: refused; no temp file; no list', () => {
    const dir = freshDir()
    const c = new AbortController()
    expect(() => write(dir, KEYS, { signal: c.signal, io: { writeSync: (fd, buf) => { const k = fs.writeSync(fd, buf.subarray(0, 5)); c.abort(); return k } } })).toThrow(/interrupted/)
    expect(fs.readdirSync(dir)).toEqual([])
  })
  it('interrupted AFTER the write, before the rename: refused; no temp file; the previous state is unchanged', () => {
    const dir = freshDir()
    const c = new AbortController()
    expect(() => write(dir, KEYS, { signal: c.signal, io: { closeSync: fd => { fs.closeSync(fd); c.abort() } } })).toThrow(/interrupted/)
    expect(fs.readdirSync(dir)).toEqual([])
  })
  it('the signal handler\'s cleanup (cleanupPublicHeadKeyListTemps) removes a pending temporary file mid-write', () => {
    const dir = freshDir()
    let pendingDuring: string[] = []
    let removed = -1
    expect(() => write(dir, KEYS, { io: { fsyncSync: fd => { fs.fsyncSync(fd); pendingDuring = pendingPublicHeadKeyListTemps(); removed = cleanupPublicHeadKeyListTemps() } } })).toThrow(PublicHeadKeyListError)
    expect(pendingDuring).toHaveLength(1)
    expect(removed).toBe(1)
    expect(fs.readdirSync(dir)).toEqual([])
    expect(pendingPublicHeadKeyListTemps()).toEqual([])
    expect(cleanupPublicHeadKeyListTemps()).toBe(0)
  })
  it('a link swapped in at the target while writing is still refused before the rename', () => {
    const dir = freshDir()
    const target = freshDir()
    expect(() => write(dir, KEYS, { io: { closeSync: fd => { fs.closeSync(fd); fs.symlinkSync(target, listPath(dir), 'junction') } } })).toThrow(/symbolic link or junction/)
    expect(tempsIn(dir)).toEqual([])
    expect(fs.readdirSync(target)).toEqual([])
  })
})
