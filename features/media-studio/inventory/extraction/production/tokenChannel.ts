// P2.3 WP-2 — the identity TOKEN CHANNEL: file descriptor 3, a PIPE only (decision W2-a).
//
// In Cloud Shell the operator supplies the impersonated access token through bash process substitution, so it is
// never displayed, never written to disk, never an argument and never an environment variable, and stdin stays
// the terminal for the hidden key prompts:
//
//   node … scripts/inventory-extract.ts … \
//     3< <(gcloud auth print-access-token --impersonate-service-account=rd-inventory-extractor@<project>.iam.gserviceaccount.com)
//
// Rules (each a refusal, never a fallback):
//   • Windows is refused BEFORE fd 3 is touched — proven (2026-11-24): Node sees EBADF on fd 3 under Git Bash
//     (process substitution, exec 3<, file redirect) and cmd.exe, and PowerShell cannot redirect fd 3 at all.
//   • fd 3 must be open and a FIFO/pipe: a regular FILE (a token on disk), a terminal or a socket is refused.
//   • at most 8 KiB, one line (a single trailing newline is allowed), only OAuth bearer-token characters.
//   • the read buffer is zeroed; the token is sealed in an object whose string, JSON and inspected forms are
//     redacted. Only `bearer()` returns it (a JS string cannot be erased from memory — a documented limit).

export const TOKEN_CHANNEL_FD = 3
export const MAX_TOKEN_BYTES = 8192
const TOKEN_CHARS = /^[A-Za-z0-9._~+/=-]{20,8192}$/
const REDACTED = '[redacted access token]'

export type TokenChannelCode = 'TOKEN_CHANNEL_WINDOWS' | 'TOKEN_CHANNEL_UNAVAILABLE' | 'TOKEN_CHANNEL_NOT_A_PIPE' | 'TOKEN_TOO_LARGE' | 'TOKEN_INVALID'

/** A refusal of the token channel. The message never contains token material. */
export class TokenChannelError extends Error {
  readonly code: TokenChannelCode
  constructor(code: TokenChannelCode, message: string) { super(message); this.name = 'TokenChannelError'; this.code = code }
}

/** A sealed access token: only `bearer()` reveals it; every other rendering is redacted. */
export interface AccessToken { bearer(): string }

export function sealAccessToken(value: string): AccessToken {
  const token: AccessToken & Record<string | symbol, unknown> = {
    bearer: () => value,
    toString: () => REDACTED,
    toJSON: () => REDACTED,
    [Symbol.for('nodejs.util.inspect.custom')]: () => REDACTED,
    [Symbol.toPrimitive]: () => REDACTED,
  }
  return Object.freeze(token)
}

/** The fs surface the reader needs (injected in tests). */
export interface TokenChannelFs {
  fstatSync(fd: number): { isFIFO(): boolean; isFile(): boolean; isCharacterDevice(): boolean; isSocket(): boolean }
  readSync(fd: number, buffer: Uint8Array, offset: number, length: number, position: null): number
  closeSync(fd: number): void
}

export function readAccessTokenFromFd(opts: { fd?: number; fs: TokenChannelFs; platform: string }): AccessToken {
  const fd = opts.fd ?? TOKEN_CHANNEL_FD
  if (opts.platform === 'win32') {
    throw new TokenChannelError('TOKEN_CHANNEL_WINDOWS', 'the identity token channel (fd 3) is unavailable on Windows; run the production extraction in Cloud Shell')
  }
  let st: ReturnType<TokenChannelFs['fstatSync']>
  try { st = opts.fs.fstatSync(fd) } catch {
    throw new TokenChannelError('TOKEN_CHANNEL_UNAVAILABLE', 'no identity token on fd 3; supply it with 3< <(gcloud auth print-access-token --impersonate-service-account=…)')
  }
  if (!st.isFIFO()) {
    const kind = st.isFile() ? 'a file' : st.isCharacterDevice() ? 'a terminal or device' : st.isSocket() ? 'a socket' : 'not a pipe'
    throw new TokenChannelError('TOKEN_CHANNEL_NOT_A_PIPE', `fd 3 is ${kind}; the token must arrive through a pipe (never from a file)`)
  }
  const buf = new Uint8Array(MAX_TOKEN_BYTES + 1)
  let total = 0
  try {
    for (;;) {
      const n = opts.fs.readSync(fd, buf, total, buf.length - total, null)
      if (n === 0) break
      total += n
      if (total > MAX_TOKEN_BYTES) throw new TokenChannelError('TOKEN_TOO_LARGE', `the token on fd 3 exceeds ${MAX_TOKEN_BYTES} bytes`)
    }
    let text = Buffer.from(buf.subarray(0, total)).toString('latin1')
    if (text.endsWith('\r\n')) text = text.slice(0, -2)
    else if (text.endsWith('\n')) text = text.slice(0, -1)
    if (!TOKEN_CHARS.test(text)) throw new TokenChannelError('TOKEN_INVALID', 'the token on fd 3 is empty or not a single-line OAuth access token')
    return sealAccessToken(text)
  } catch (e) {
    if (e instanceof TokenChannelError) throw e
    throw new TokenChannelError('TOKEN_CHANNEL_UNAVAILABLE', 'the identity token could not be read from fd 3')
  } finally {
    buf.fill(0)
    try { opts.fs.closeSync(fd) } catch { /* already closed */ }
  }
}
