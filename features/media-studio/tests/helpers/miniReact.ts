// Photos V1 remediation · a minimal React hook runtime for driving a REAL hook in Node.
//
// The repo has no jsdom / Testing Library (and this task installs no packages), so tests that must
// observe a hook's actual state transitions substitute this module for 'react' via vi.mock. It
// implements exactly the hooks the upload queue uses — useState, useRef, useCallback, useMemo,
// useEffect — with React's semantics for them: state persists across renders, a setter re-renders
// (batched on a microtask), memo/callback/effect re-run only when a dependency changes by Object.is,
// and an effect's cleanup runs before it re-runs and on unmount.

type Deps = readonly unknown[] | undefined

interface Fiber {
  slots:   unknown[]
  index:   number
  effects: (() => void)[]
  dirty:   boolean
  render:  () => void
  unmount: (() => void)[]
}

let current: Fiber | null = null

function fiber(): Fiber {
  if (!current) throw new Error('miniReact: hook called outside renderHook')
  return current
}
const changed = (a: Deps, b: Deps) =>
  !a || !b || a.length !== b.length || a.some((v, i) => !Object.is(v, b[i]))

export function useState<T>(initial: T | (() => T)): [T, (v: T | ((p: T) => T)) => void] {
  const f = fiber()
  const i = f.index++
  if (!(i in f.slots)) {
    const value = typeof initial === 'function' ? (initial as () => T)() : initial
    const set = (v: T | ((p: T) => T)) => {
      const cell = f.slots[i] as { value: T }
      const next = typeof v === 'function' ? (v as (p: T) => T)(cell.value) : v
      if (Object.is(next, cell.value)) return
      cell.value = next
      if (!f.dirty) { f.dirty = true; queueMicrotask(() => { f.dirty = false; f.render() }) }
    }
    f.slots[i] = { value, set }
  }
  const cell = f.slots[i] as { value: T; set: (v: T | ((p: T) => T)) => void }
  return [cell.value, cell.set]
}

export function useRef<T>(initial: T): { current: T } {
  const f = fiber()
  const i = f.index++
  if (!(i in f.slots)) f.slots[i] = { current: initial }
  return f.slots[i] as { current: T }
}

export function useMemo<T>(fn: () => T, deps: Deps): T {
  const f = fiber()
  const i = f.index++
  const cell = f.slots[i] as { deps: Deps; value: T } | undefined
  if (!cell || changed(cell.deps, deps)) {
    f.slots[i] = { deps, value: fn() }
  }
  return (f.slots[i] as { value: T }).value
}

export function useCallback<T>(fn: T, deps: Deps): T {
  // This module IS the hook runtime under test, not a component — the React lint rules do not apply.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => fn, deps)
}

export function useEffect(fn: () => void | (() => void), deps?: Deps): void {
  const f = fiber()
  const i = f.index++
  const cell = f.slots[i] as { deps: Deps; cleanup?: () => void } | undefined
  if (!cell || changed(cell.deps, deps)) {
    const next: { deps: Deps; cleanup?: () => void } = { deps, cleanup: cell?.cleanup }
    f.slots[i] = next
    f.effects.push(() => {
      next.cleanup?.()
      const c = fn()
      next.cleanup = typeof c === 'function' ? c : undefined
    })
  }
}

/** Renders `hook` once and keeps re-rendering it whenever its state changes. */
export function renderHook<T>(hook: () => T): { result: () => T; flush: () => Promise<void>; unmount: () => void } {
  let value: T
  const f: Fiber = {
    slots: [], index: 0, effects: [], dirty: false, unmount: [],
    render: () => {
      f.index = 0
      f.effects = []
      current = f
      try { value = hook() } finally { current = null }
      for (const e of f.effects) e()
    },
  }
  f.render()
  return {
    result: () => value,
    /** Lets pending microtasks, re-renders and timers of 0 ms settle. */
    flush: async () => { for (let k = 0; k < 20; k++) await new Promise(r => setTimeout(r, 0)) },
    unmount: () => {
      for (const s of f.slots) (s as { cleanup?: () => void } | undefined)?.cleanup?.()
    },
  }
}
