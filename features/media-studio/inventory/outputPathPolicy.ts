// P2.3 Phase A · A4 — where an inventory dataset may be written.
//
// A sanitized dataset still holds raw event / gallery / asset ids and storage keys (D8), so it must never
// land where it could be committed, synced, backed up or mistaken for configuration. Every rule FAILS
// CLOSED. Paths are judged on their REAL location (symlinks and junctions resolved).
//
// Refused:
//   • the main repository, every linked Git worktree (read from <common git dir>/worktrees/*/gitdir; no git
//     command is run) and any directory that CONTAINS one of them;
//   • any directory inside a source tree: an ancestor holding `.git` or `package.json` (any project);
//   • credential, configuration, build, dependency, backup and cloud-sync directories (by path segment);
//   • operating-system / program directories, UNC and device paths;
//   • file names that look like environment files, configuration, credentials, keys, backups or code;
//   • an existing file (never overwritten) and a missing or non-directory parent.

import fs from 'node:fs'
import path from 'node:path'

export type OutputPathResult = { ok: true; path: string; dir: string } | { ok: false; error: string }

const REFUSED_SEGMENT = /^(\.git|\.ssh|\.aws|\.azure|\.gnupg|\.kube|\.docker|\.config|\.gcloud|gcloud|\.vercel|\.firebase|\.next.*|node_modules|\.?backups?|.*[-_. ]backups?|backups?[-_. ].*|.*\.bak|\.?credentials?|\.?secrets?|onedrive.*|dropbox|google ?drive|icloud.*|icloud ?drive|box sync)$/i
const REFUSED_FILENAME = /(^\.)|(\.env\b)|(^env\.)|(^(package|package-lock|tsconfig|jsconfig|firebase|vercel|next\.config)\b)|(credential|secret|passw|token|private|apikey|api-key|keyfile|\.key\b|\.pem\b|backup|\.bak\b)/i
const CODE_EXT = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|sh|ps1|bat|cmd|py)$/i

const real = (p: string) => fs.realpathSync.native(p)
const norm = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p)
/** true when `child` is `parent` or inside it (both already real + absolute). */
export function isWithin(child: string, parent: string): boolean {
  const rel = path.relative(norm(parent), norm(child))
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

/**
 * The main worktree and every linked worktree of the repository at `repoRoot` (real paths). Reads the
 * Git metadata files directly; never runs git. Unreadable metadata contributes nothing beyond repoRoot.
 */
export function repositoryRoots(repoRoot: string): string[] {
  const roots = new Set<string>()
  const add = (p: string) => { try { roots.add(real(p)) } catch { roots.add(path.resolve(p)) } }
  add(repoRoot)
  try {
    const dotGit = path.join(repoRoot, '.git')
    let gitDir = dotGit
    if (fs.statSync(dotGit).isFile()) {
      const m = /^gitdir:\s*(.+)\s*$/m.exec(fs.readFileSync(dotGit, 'utf8'))
      if (!m) return [...roots]
      gitDir = path.resolve(repoRoot, m[1].trim())
    }
    let commonDir = gitDir
    try { commonDir = path.resolve(gitDir, fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim()) } catch { /* a main worktree has no commondir file */ }
    if (path.basename(commonDir).toLowerCase() === '.git') add(path.dirname(commonDir))
    const wt = path.join(commonDir, 'worktrees')
    if (fs.existsSync(wt)) {
      for (const name of fs.readdirSync(wt)) {
        try { add(path.dirname(path.resolve(wt, name, fs.readFileSync(path.join(wt, name, 'gitdir'), 'utf8').trim()))) } catch { /* a stale entry */ }
      }
    }
  } catch { /* not a git checkout: repoRoot alone */ }
  return [...roots]
}

function protectedSystemRoots(env: NodeJS.ProcessEnv): string[] {
  const v = (k: string) => (env[k] ? [env[k] as string] : [])
  return process.platform === 'win32'
    ? [...v('SystemRoot'), ...v('windir'), ...v('ProgramFiles'), ...v('ProgramFiles(x86)'), ...v('ProgramW6432'), ...v('ProgramData')]
    : ['/etc', '/usr', '/bin', '/sbin', '/lib', '/boot', '/var/lib', '/System', '/Library', '/Applications']
}

/** Judges an output (or input) dataset path. `repoRoot` is the repository the CLI runs from. */
export function checkOutputPath(target: string, ctx: { repoRoot: string; env?: NodeJS.ProcessEnv; mustNotExist?: boolean; extensions?: readonly string[] }): OutputPathResult {
  const env = ctx.env ?? process.env
  if (typeof target !== 'string' || target.trim() === '' || target.includes('\0')) return { ok: false, error: 'the path is empty or invalid' }
  if (/^(\\\\|\/\/)/.test(target)) return { ok: false, error: 'network (UNC) and device paths are refused' }
  const abs = path.resolve(target)
  const base = path.basename(abs)
  const exts = (ctx.extensions ?? ['.json']).map(e => e.toLowerCase())
  if (!exts.some(e => base.toLowerCase().endsWith(e)) || CODE_EXT.test(base)) return { ok: false, error: `the file name must end in ${exts.join(' or ')}` }
  if (REFUSED_FILENAME.test(base)) return { ok: false, error: 'the file name looks like an environment, configuration, credential, key or backup file' }

  let dir: string
  try {
    const st = fs.statSync(path.dirname(abs))
    if (!st.isDirectory()) return { ok: false, error: 'the parent directory does not exist' }
    dir = real(path.dirname(abs))
  } catch { return { ok: false, error: 'the parent directory does not exist' } }
  const file = path.join(dir, base)
  if (ctx.mustNotExist !== false) {
    try { fs.lstatSync(file); return { ok: false, error: 'the file already exists (datasets are never overwritten)' } } catch { /* absent: good */ }
  }

  const why = judgeRealDirectory(dir, ctx.repoRoot, env)
  if (why) return { ok: false, error: why }
  return { ok: true, path: file, dir }
}

/**
 * RD-STORAGE Commit 1 — the ONE directory judgement every inventory/reconciliation output uses. `dir` must already be
 * a REAL path (symlinks and Windows junctions resolved by realpathSync.native), so a link that points into the
 * repository, a worktree, a system or credential directory is judged by where it really leads. Returns why the
 * directory is refused, or null.
 */
export function judgeRealDirectory(dir: string, repoRoot: string, env: NodeJS.ProcessEnv = process.env): string | null {
  for (const root of repositoryRoots(repoRoot)) {
    if (isWithin(dir, root)) return 'the path is inside the repository or one of its Git worktrees'
    if (isWithin(root, dir)) return 'the directory contains the repository or one of its Git worktrees'
  }
  for (const sys of protectedSystemRoots(env)) {
    try { if (isWithin(dir, real(sys))) return 'the path is inside an operating-system or program directory' } catch { /* absent root */ }
  }
  const segments = dir.split(/[\\/]+/).filter(Boolean)
  if (segments.some(s => REFUSED_SEGMENT.test(s))) return 'the path is inside a credential, configuration, build, dependency, backup or cloud-sync directory'
  for (let d = dir; ; d = path.dirname(d)) {
    for (const marker of ['.git', 'package.json']) {
      if (fs.existsSync(path.join(d, marker))) return 'the path is inside a source tree (an enclosing directory holds .git or package.json)'
    }
    if (path.dirname(d) === d) break
  }
  return null
}


/**
 * RD-STORAGE Commit 1 — judges an output DIRECTORY (it may not exist yet; its parent must). The real location is
 * judged: an existing directory through realpath, a new one through its parent's realpath, so a symlink or junction
 * anywhere on the way cannot place output inside the repository or another refused location.
 */
export function checkOutputDir(target: string, ctx: { repoRoot: string; env?: NodeJS.ProcessEnv }): OutputPathResult {
  const env = ctx.env ?? process.env
  if (typeof target !== 'string' || target.trim() === '' || target.includes('\0')) return { ok: false, error: 'the directory is empty or invalid' }
  if (/^(\\\\|\/\/)/.test(target)) return { ok: false, error: 'network (UNC) and device paths are refused' }
  const abs = path.resolve(target)
  let dir: string
  try {
    const st = fs.lstatSync(abs)
    if (!st.isDirectory() && !st.isSymbolicLink()) return { ok: false, error: 'the path exists and is not a directory' }
    dir = real(abs)
    if (!fs.statSync(dir).isDirectory()) return { ok: false, error: 'the path exists and is not a directory' }
  } catch {
    try {
      if (!fs.statSync(path.dirname(abs)).isDirectory()) return { ok: false, error: 'the parent directory does not exist' }
      dir = path.join(real(path.dirname(abs)), path.basename(abs))
    } catch { return { ok: false, error: 'the parent directory does not exist' } }
  }
  const why = judgeRealDirectory(dir, ctx.repoRoot, env)
  return why ? { ok: false, error: why } : { ok: true, path: dir, dir }
}

/** Creates `file` EXCLUSIVELY (never overwrites; fails if anything already exists there), owner-only where supported. */
export function writeFileExclusive(file: string, data: string): void {
  fs.writeFileSync(file, data, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
}

/**
 * Publishes a completed temporary file at `final` WITHOUT ever replacing an existing file: a hard link fails with
 * EEXIST if `final` exists (rename would silently replace it on Windows). The temporary file is removed either way.
 */
export function publishExclusive(tmp: string, final: string): void {
  try { fs.linkSync(tmp, final) } finally { try { fs.unlinkSync(tmp) } catch { /* already gone */ } }
}
