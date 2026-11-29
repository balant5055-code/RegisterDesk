// P2.3 Phase A · A4 — hidden key entry from an INTERACTIVE TERMINAL only.
//
// • Refuses unless the input is a TTY that supports raw mode: a key can never arrive from piped stdin, a
//   redirected file, an argument or the environment.
// • Echoes NOTHING per keystroke (not even "*", which would reveal the length).
// • Raw mode is always restored and the listener removed, on success, error, Ctrl-C or end of input.
// • Ctrl-C / Ctrl-D abort; Backspace deletes; Ctrl-U clears; terminal escape sequences (arrow keys…) are
//   ignored; input longer than `maxBytes` is refused.
// • Bytes are collected in a fixed Buffer that is zero-filled before returning; the caller receives a
//   copy and should zero it when done. LIMITATION: JavaScript cannot guarantee key material is erased —
//   stream chunks, decoding to text and garbage-collected copies are outside any API's control.
// • P2.3 WP-7 (L3) — an optional AbortSignal: if it is already aborted the prompt is refused at once (nothing is
//   written, raw mode is never entered); if it aborts while the prompt waits, the prompt ends exactly as a Ctrl-C does
//   (INTERRUPTED; listeners removed, raw mode restored, input paused, buffer zeroed). Without a signal: unchanged.

export interface HiddenPromptInput {
  isTTY?: boolean
  setRawMode?: (mode: boolean) => unknown
  on(event: 'data', l: (chunk: Buffer | string) => void): unknown
  on(event: 'end' | 'close', l: () => void): unknown
  on(event: 'error', l: (e: Error) => void): unknown
  removeListener(event: string, l: (...a: never[]) => void): unknown
  resume(): unknown
  pause(): unknown
}
export interface HiddenPromptOutput { write(s: string): unknown }

export type HiddenPromptErrorCode = 'NOT_A_TTY' | 'INTERRUPTED' | 'EOF' | 'TOO_LONG' | 'EMPTY' | 'INPUT_ERROR'
export class HiddenPromptError extends Error {
  constructor(public code: HiddenPromptErrorCode, message: string) { super(message); this.name = 'HiddenPromptError' }
}

export function promptHidden(label: string, io: { input: HiddenPromptInput; output: HiddenPromptOutput }, opts: { maxBytes?: number; signal?: AbortSignal } = {}): Promise<Uint8Array> {
  const { input, output } = io
  if (opts.signal?.aborted) return Promise.reject(new HiddenPromptError('INTERRUPTED', 'key entry was interrupted'))
  if (input.isTTY !== true || typeof input.setRawMode !== 'function') {
    return Promise.reject(new HiddenPromptError('NOT_A_TTY', 'keys are read only from an interactive terminal (never from piped input, a file, an argument or the environment)'))
  }
  const max = opts.maxBytes ?? 4096
  const buf = Buffer.alloc(max)
  let len = 0
  let escape: 0 | 1 | 2 = 0                                  // 1 = after ESC, 2 = inside a CSI sequence
  return new Promise<Uint8Array>((resolve, reject) => {
    let done = false
    const finish = (err: HiddenPromptError | null) => {
      if (done) return
      done = true
      opts.signal?.removeEventListener('abort', onAbort)
      input.removeListener('data', onData as never)
      input.removeListener('end', onEnd as never)
      input.removeListener('close', onEnd as never)
      input.removeListener('error', onError as never)
      try { input.setRawMode!(false) } finally { input.pause() }
      output.write('\n')
      if (err) { buf.fill(0); reject(err); return }
      if (len === 0) { buf.fill(0); reject(new HiddenPromptError('EMPTY', 'nothing was entered')); return }
      const out = new Uint8Array(buf.subarray(0, len))
      buf.fill(0)
      resolve(out)
    }
    const onData = (chunk: Buffer | string) => {
      const bytes = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
      for (const b of bytes) {
        if (escape === 1) { escape = b === 0x5b ? 2 : 0; continue }
        if (escape === 2) { if (b >= 0x40 && b <= 0x7e) escape = 0; continue }
        if (b === 0x1b) { escape = 1; continue }
        if (b === 0x03) return finish(new HiddenPromptError('INTERRUPTED', 'key entry was interrupted'))
        if (b === 0x04) return finish(new HiddenPromptError('EOF', 'key entry was aborted'))
        if (b === 0x0d || b === 0x0a) return finish(null)
        if (b === 0x7f || b === 0x08) { if (len > 0) buf[--len] = 0; continue }
        if (b === 0x15) { buf.fill(0, 0, len); len = 0; continue }
        if (b < 0x20) continue
        if (len >= max) return finish(new HiddenPromptError('TOO_LONG', `the input is longer than ${max} bytes`))
        buf[len++] = b
      }
    }
    const onEnd = () => finish(new HiddenPromptError('EOF', 'the terminal closed before the key was entered'))
    const onError = () => finish(new HiddenPromptError('INPUT_ERROR', 'the terminal could not be read'))
    const onAbort = () => finish(new HiddenPromptError('INTERRUPTED', 'key entry was interrupted'))
    output.write(label)
    input.setRawMode!(true)
    input.on('data', onData)
    input.on('end', onEnd)
    input.on('close', onEnd)
    input.on('error', onError)
    opts.signal?.addEventListener('abort', onAbort, { once: true })
    input.resume()
  })
}
