import type { NavCommand } from './gamepad'

// Controller input that arrives while a page is still showing its skeleton and has nothing focusable yet would
// otherwise be dropped. The series page turns this on while it loads (`beginDeferredInput()`); D-pad and L1/R1
// commands dispatched while the page has no [data-focusable] are kept, and the page replays them once its content
// is up (`takeDeferredInput()`). It also remembers whether focus was moved on purpose during loading, so the page's
// own initial focus doesn't pull it back.

type Deferred = { kind: 'move'; dir: 'up' | 'down' | 'left' | 'right' } | { kind: 'season'; step: -1 | 1 }

let active = false
let queue: Deferred[] = []
// Focus landed on a focusable in the page while it was loading, other than through the app's own focus calls.
let moved = false
// > 0 while the app itself moves focus (the focus guard, the page's own initial focus).
let autoDepth = 0

export function beginDeferredInput() {
  active = true
  queue = []
  moved = false
}

export function endDeferredInput() {
  active = false
  queue = []
  moved = false
}

// focusin listener: only focus landing on a focusable inside the page counts (not <body>, not the #app-content sink,
// not the side menu).
export function noteFocusMoved(e: FocusEvent) {
  const t = e.target as HTMLElement | null
  if (!active || autoDepth > 0 || !t?.hasAttribute?.('data-focusable') || !t.closest('#app-content')) return
  moved = true
}

// Run `fn` (which focuses something) without counting it as the user moving focus.
export function autoFocus(fn: () => void) {
  autoDepth++
  try {
    fn()
  } finally {
    autoDepth--
  }
}

export function focusMovedWhileLoading(): boolean {
  return moved
}

// Called once per dispatched command, after it ran, with the number of focusable elements the page had before it.
export function noteCommand(cmd: NavCommand, focusablesBefore: number) {
  if (!active) return
  // Back, confirm, menu and search do something on their own even with nothing focusable.
  if (cmd === 'cancel' || cmd === 'menu' || cmd === 'search' || cmd === 'confirm') {
    queue = []
    return
  }
  if (focusablesBefore > 0) return
  if (cmd === 'up' || cmd === 'down' || cmd === 'left' || cmd === 'right') queue.push({ kind: 'move', dir: cmd })
  else if (cmd === 'prev') queue.push({ kind: 'season', step: -1 })
  else if (cmd === 'next') queue.push({ kind: 'season', step: 1 })
}

export function takeDeferredInput(): Deferred[] {
  const q = queue
  queue = []
  return q
}
