// M1-4 — attendee navigation accessibility: active-route matching and the mobile drawer's
// keyboard / focus / scroll behaviour. Browser-safe and DOM-agnostic: the drawer behaviour
// takes the few DOM capabilities it needs as an interface, so the node tests drive it with
// plain fakes (no DOM library).

/** Everything a keyboard user can land on inside the drawer, in DOM order. */
export const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

/**
 * Is the nav item for `href` the current page? `exact` items (the dashboard) match only
 * themselves; every other item also matches its nested routes — on a SEGMENT boundary, so
 * `/attendee/tickets/abc` activates Tickets but `/attendee/ticketsX` does not.
 * A trailing slash is ignored.
 */
export function isNavActive(pathname: string | null | undefined, href: string, exact = false): boolean {
  if (!pathname) return false
  const path = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname
  if (path === href) return true
  return !exact && path.startsWith(`${href}/`)
}

/**
 * Focus trap step. Given how many focusable elements the drawer has, which one is focused
 * (-1 = focus is outside the drawer) and the direction, returns the index to move focus to —
 * or null when the browser's own Tab order already stays inside (no wrap needed).
 */
export function nextTrapIndex(count: number, current: number, backwards: boolean): number | null {
  if (count <= 0) return null
  if (current < 0 || current >= count) return backwards ? count - 1 : 0
  if (backwards && current === 0) return count - 1
  if (!backwards && current === count - 1) return 0
  return null
}

// ─── The drawer's behaviour while open ───────────────────────────────────────

export interface FocusableLike { focus(): void; isConnected?: boolean }
export interface KeyEventLike { key: string; shiftKey: boolean; preventDefault(): void }
export interface DrawerEnv {
  doc: {
    activeElement: unknown
    addEventListener(type: 'keydown', fn: (e: KeyEventLike) => void): void
    removeEventListener(type: 'keydown', fn: (e: KeyEventLike) => void): void
    body: { style: { overflow: string } }
  }
  /** The dialog element. */
  container: { querySelectorAll(selector: string): ArrayLike<FocusableLike> }
  /** The menu button that opened the drawer — focus returns here on close. */
  opener: FocusableLike | null
  onClose: () => void
}

/**
 * Called when the drawer opens; returns the cleanup to call when it closes (or the shell
 * unmounts). While open:
 *   • body scrolling is locked (the previous `overflow` value is restored afterwards);
 *   • focus moves to the first focusable element in the drawer (its Close button);
 *   • Escape closes it;
 *   • Tab / Shift+Tab wrap inside it (focus that somehow escaped is pulled back in).
 * Cleanup removes the listener, restores scrolling, and returns focus to the menu button —
 * unless the button is gone (the shell unmounted with the drawer open).
 */
export function attachDrawerBehavior(env: DrawerEnv): () => void {
  const { doc, container, opener, onClose } = env
  const previousOverflow = doc.body.style.overflow
  doc.body.style.overflow = 'hidden'

  const focusables = () => Array.from(container.querySelectorAll(FOCUSABLE_SELECTOR))
  focusables()[0]?.focus()

  const onKeyDown = (e: KeyEventLike) => {
    if (e.key === 'Escape') { e.preventDefault(); onClose(); return }
    if (e.key !== 'Tab') return
    const list = focusables()
    if (list.length === 0) { e.preventDefault(); return }
    const target = nextTrapIndex(list.length, list.indexOf(doc.activeElement as FocusableLike), e.shiftKey)
    if (target !== null) { e.preventDefault(); list[target].focus() }
  }
  doc.addEventListener('keydown', onKeyDown)

  return () => {
    doc.removeEventListener('keydown', onKeyDown)
    doc.body.style.overflow = previousOverflow
    if (opener && opener.isConnected !== false) opener.focus()
  }
}
