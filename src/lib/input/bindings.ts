import { buttonToCommand, type NavCommand } from './gamepad'

// User-rebindable gamepad controls for in-player skip and episode switching, persisted in localStorage.
// Each binding can be a single button (e.g. R2), a double-press (e.g. R1 ×2), or a 2-button chord
// (e.g. L1 + R1). Defaults: skip back/forward = L2/R2 (so Steam+R1 screenshot chord never triggers a
// skip); next/previous episode = unbound (null) until the user assigns one.
// Only non-nav buttons (shoulders, triggers, Y, stick clicks) are bindable so A/B/X/D-pad/Menu stay safe.
const KEY_FWD = 'cr.bind.skipForward'
const KEY_BACK = 'cr.bind.skipBack'
const KEY_NEXT_EP = 'cr.bind.nextEpisode'
const KEY_PREV_EP = 'cr.bind.prevEpisode'
export const DEFAULT_SKIP_FORWARD = 7 // R2
export const DEFAULT_SKIP_BACK = 6 // L2

export type ControlBinding =
  | { kind: 'single'; button: number }
  | { kind: 'double'; button: number }
  | { kind: 'chord'; buttons: [number, number] }

export type BoundCommand = 'nextEpisode' | 'prevEpisode' | 'next' | 'prev'

export const DEFAULT_SKIP_FORWARD_BINDING: ControlBinding = { kind: 'single', button: DEFAULT_SKIP_FORWARD }
export const DEFAULT_SKIP_BACK_BINDING: ControlBinding = { kind: 'single', button: DEFAULT_SKIP_BACK }

// Non-nav buttons safe to bind: Y (3), L1 (4), R1 (5), L2 (6), R2 (7), L3 (10), R3 (11).
export const BINDABLE = new Set([3, 4, 5, 6, 7, 10, 11])

// Timing windows shared by capture and runtime combo detection.
export const DOUBLE_TAP_MS = 350
export const CHORD_GRACE_MS = 85

export function normalizeBinding(b: ControlBinding | null | undefined): ControlBinding | null {
  if (!b) return null
  if (b.kind === 'single' || b.kind === 'double') {
    return BINDABLE.has(b.button) ? { kind: b.kind, button: b.button } : null
  }
  if (b.kind === 'chord') {
    const [a, c] = b.buttons
    if (a === c || !BINDABLE.has(a) || !BINDABLE.has(c)) return null
    return { kind: 'chord', buttons: a < c ? [a, c] : [c, a] }
  }
  return null
}

export function bindingsEqual(a: ControlBinding | null, b: ControlBinding | null): boolean {
  if (a === b) return true
  if (!a || !b || a.kind !== b.kind) return false
  if (a.kind === 'chord' && b.kind === 'chord') {
    return a.buttons[0] === b.buttons[0] && a.buttons[1] === b.buttons[1]
  }
  if ((a.kind === 'single' && b.kind === 'single') || (a.kind === 'double' && b.kind === 'double')) {
    return a.button === b.button
  }
  return false
}

export function serializeBinding(b: ControlBinding): string {
  if (b.kind === 'single') return String(b.button)
  if (b.kind === 'double') return `${b.button}x2`
  const [a, c] = b.buttons[0] < b.buttons[1] ? b.buttons : [b.buttons[1], b.buttons[0]]
  return `${a}+${c}`
}

export function parseBinding(raw: string | null): ControlBinding | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (/^\d+$/.test(trimmed)) {
    return normalizeBinding({ kind: 'single', button: Number(trimmed) })
  }
  const dbl = /^(\d+)x2$/i.exec(trimmed)
  if (dbl) {
    return normalizeBinding({ kind: 'double', button: Number(dbl[1]) })
  }
  const chord = /^(\d+)\+(\d+)$/.exec(trimmed)
  if (chord) {
    return normalizeBinding({ kind: 'chord', buttons: [Number(chord[1]), Number(chord[2])] })
  }
  return null
}

function readRequiredBinding(key: string, def: ControlBinding): ControlBinding {
  try {
    return parseBinding(localStorage.getItem(key)) ?? def
  } catch {
    return def
  }
}

function readOptionalBinding(key: string): ControlBinding | null {
  try {
    return parseBinding(localStorage.getItem(key))
  } catch {
    return null
  }
}

function writeOptionalBinding(key: string, binding: ControlBinding | null): void {
  try {
    if (binding === null) {
      localStorage.removeItem(key)
      return
    }
    const clean = normalizeBinding(binding)
    if (!clean) return
    localStorage.setItem(key, serializeBinding(clean))
  } catch {
    /* ignore */
  }
}

export const getSkipForwardBinding = (): ControlBinding => readRequiredBinding(KEY_FWD, DEFAULT_SKIP_FORWARD_BINDING)
export const getSkipBackBinding = (): ControlBinding => readRequiredBinding(KEY_BACK, DEFAULT_SKIP_BACK_BINDING)
export const getNextEpisodeBinding = (): ControlBinding | null => readOptionalBinding(KEY_NEXT_EP)
export const getPrevEpisodeBinding = (): ControlBinding | null => readOptionalBinding(KEY_PREV_EP)

export function setSkipForwardBinding(binding: ControlBinding): void {
  const clean = normalizeBinding(binding)
  if (!clean) return
  try {
    const prevFwd = getSkipForwardBinding()
    const curBack = getSkipBackBinding()
    localStorage.setItem(KEY_FWD, serializeBinding(clean))
    if (bindingsEqual(curBack, clean) && !bindingsEqual(prevFwd, clean)) {
      localStorage.setItem(KEY_BACK, serializeBinding(prevFwd))
    }
    if (bindingsEqual(getNextEpisodeBinding(), clean)) localStorage.removeItem(KEY_NEXT_EP)
    if (bindingsEqual(getPrevEpisodeBinding(), clean)) localStorage.removeItem(KEY_PREV_EP)
  } catch {
    /* ignore */
  }
}

export function setSkipBackBinding(binding: ControlBinding): void {
  const clean = normalizeBinding(binding)
  if (!clean) return
  try {
    const prevBack = getSkipBackBinding()
    const curFwd = getSkipForwardBinding()
    localStorage.setItem(KEY_BACK, serializeBinding(clean))
    if (bindingsEqual(curFwd, clean) && !bindingsEqual(prevBack, clean)) {
      localStorage.setItem(KEY_FWD, serializeBinding(prevBack))
    }
    if (bindingsEqual(getNextEpisodeBinding(), clean)) localStorage.removeItem(KEY_NEXT_EP)
    if (bindingsEqual(getPrevEpisodeBinding(), clean)) localStorage.removeItem(KEY_PREV_EP)
  } catch {
    /* ignore */
  }
}

export function setNextEpisodeBinding(binding: ControlBinding | null): void {
  const clean = normalizeBinding(binding)
  writeOptionalBinding(KEY_NEXT_EP, clean)
  if (clean && bindingsEqual(getPrevEpisodeBinding(), clean)) writeOptionalBinding(KEY_PREV_EP, null)
}

export function setPrevEpisodeBinding(binding: ControlBinding | null): void {
  const clean = normalizeBinding(binding)
  writeOptionalBinding(KEY_PREV_EP, clean)
  if (clean && bindingsEqual(getNextEpisodeBinding(), clean)) writeOptionalBinding(KEY_NEXT_EP, null)
}

// Legacy single-button helpers kept for compatibility.
export const getSkipForwardBtn = (): number => {
  const b = getSkipForwardBinding()
  return b.kind === 'single' ? b.button : DEFAULT_SKIP_FORWARD
}
export const getSkipBackBtn = (): number => {
  const b = getSkipBackBinding()
  return b.kind === 'single' ? b.button : DEFAULT_SKIP_BACK
}
export const getNextEpisodeBtn = (): number | null => {
  const b = getNextEpisodeBinding()
  return b?.kind === 'single' ? b.button : null
}
export const getPrevEpisodeBtn = (): number | null => {
  const b = getPrevEpisodeBinding()
  return b?.kind === 'single' ? b.button : null
}
export const setSkipForwardBtn = (i: number): void => setSkipForwardBinding({ kind: 'single', button: i })
export const setSkipBackBtn = (i: number): void => setSkipBackBinding({ kind: 'single', button: i })
export const setNextEpisodeBtn = (i: number | null): void =>
  setNextEpisodeBinding(i === null ? null : { kind: 'single', button: i })
export const setPrevEpisodeBtn = (i: number | null): void =>
  setPrevEpisodeBinding(i === null ? null : { kind: 'single', button: i })

// Standard-mapping gamepad button index -> friendly Steam Deck label.
const BTN_NAMES: Record<number, string> = {
  0: 'A',
  1: 'B',
  2: 'X',
  3: 'Y',
  4: 'L1',
  5: 'R1',
  6: 'L2',
  7: 'R2',
  8: 'View',
  9: 'Menu',
  10: 'L3',
  11: 'R3',
  12: 'D-pad Up',
  13: 'D-pad Down',
  14: 'D-pad Left',
  15: 'D-pad Right',
  16: 'Guide'
}
export const buttonName = (i: number | null): string => (i === null ? 'None' : BTN_NAMES[i] ?? `Button ${i}`)

export function bindingLabel(b: ControlBinding | null): string {
  if (!b) return 'None'
  if (b.kind === 'single') return buttonName(b.button)
  if (b.kind === 'double') return `${buttonName(b.button)} ×2`
  return `${buttonName(b.buttons[0])} + ${buttonName(b.buttons[1])}`
}

export function getUserBindings(): Array<{ cmd: BoundCommand; binding: ControlBinding }> {
  const out: Array<{ cmd: BoundCommand; binding: ControlBinding }> = []
  const nextEp = getNextEpisodeBinding()
  const prevEp = getPrevEpisodeBinding()
  if (nextEp) out.push({ cmd: 'nextEpisode', binding: nextEp })
  if (prevEp) out.push({ cmd: 'prevEpisode', binding: prevEp })
  out.push({ cmd: 'next', binding: getSkipForwardBinding() })
  out.push({ cmd: 'prev', binding: getSkipBackBinding() })
  return out
}

// Resolve a single gamepad button press to a command. Nav map FIRST (A/B/X/D-pad/Menu ALWAYS keep
// their action), then single-button episode binds, then single-button skip binds.
export function resolveButton(i: number): NavCommand | null {
  const nav = buttonToCommand(i)
  if (nav) return nav
  for (const { cmd, binding } of getUserBindings()) {
    if (binding.kind === 'single' && binding.button === i) return cmd
  }
  return null
}

export function resolveDouble(i: number): BoundCommand | null {
  if (!BINDABLE.has(i)) return null
  for (const { cmd, binding } of getUserBindings()) {
    if (binding.kind === 'double' && binding.button === i) return cmd
  }
  return null
}

export function resolveChord(a: number, b: number): BoundCommand | null {
  if (a === b || !BINDABLE.has(a) || !BINDABLE.has(b)) return null
  const lo = a < b ? a : b
  const hi = a < b ? b : a
  for (const { cmd, binding } of getUserBindings()) {
    if (binding.kind === 'chord' && binding.buttons[0] === lo && binding.buttons[1] === hi) return cmd
  }
  return null
}

// One-shot capture for single button, double-press (tap twice), or 2-button chord (hold first + press second).
// While armed the poller routes every button edge here so nothing fires commands underneath.
// Pressing B (1) clears an optional bind (allowClear) or cancels capture for required binds.
interface CaptureSession {
  onDone: (binding: ControlBinding | null) => void
  onCancel?: () => void
  onPreview?: (text: string) => void
  allowClear: boolean
  heldFirst: number | null
  waitingDoubleBtn: number | null
  waitingDoubleUntil: number
  timer: ReturnType<typeof setTimeout> | null
}

let capture: CaptureSession | null = null

function clearCaptureTimer(s: CaptureSession | null) {
  if (s?.timer) {
    clearTimeout(s.timer)
    s.timer = null
  }
}

function finishCapture(binding: ControlBinding | null) {
  const s = capture
  if (!s) return
  clearCaptureTimer(s)
  capture = null
  s.onDone(binding)
}

export function isCaptureArmed(): boolean {
  return capture !== null
}

export function armBindingCapture(
  cb: (binding: ControlBinding | null) => void,
  opts: { allowClear?: boolean; onPreview?: (text: string) => void; onCancel?: () => void } = {}
): void {
  cancelButtonCapture()
  capture = {
    onDone: cb,
    onCancel: opts.onCancel,
    onPreview: opts.onPreview,
    allowClear: !!opts.allowClear,
    heldFirst: null,
    waitingDoubleBtn: null,
    waitingDoubleUntil: 0,
    timer: null
  }
}

export function armButtonCapture(cb: (index: number | null) => void, allowClear = false): void {
  armBindingCapture((b) => cb(b?.kind === 'single' ? b.button : null), { allowClear })
}

export function cancelButtonCapture(): void {
  clearCaptureTimer(capture)
  capture = null
}

/** Feed a button press/release edge into an active capture session. Returns true when consumed. */
export function feedCaptureEdge(index: number, pressed: boolean, nowMs = performance.now()): boolean {
  const s = capture
  if (!s) return false

  if (pressed) {
    // B (1) clears optional binds or cancels required-bind capture when no bindable button is held.
    if (index === 1 && s.heldFirst === null) {
      if (s.allowClear) {
        finishCapture(null)
      } else {
        const onCancel = s.onCancel
        cancelButtonCapture()
        onCancel?.()
      }
      return true
    }

    if (!BINDABLE.has(index)) return true

    // Second different bindable button pressed while first is still held -> immediate 2-button chord.
    if (s.heldFirst !== null && index !== s.heldFirst) {
      const a = s.heldFirst
      const b = index
      finishCapture({ kind: 'chord', buttons: a < b ? [a, b] : [b, a] })
      return true
    }

    // Same button pressed again within the double-tap window -> immediate double-press bind.
    if (s.waitingDoubleBtn !== null) {
      clearCaptureTimer(s)
      if (index === s.waitingDoubleBtn && nowMs <= s.waitingDoubleUntil) {
        finishCapture({ kind: 'double', button: index })
        return true
      }
      // Different button pressed after releasing the first: start fresh with this button.
      s.waitingDoubleBtn = null
      s.waitingDoubleUntil = 0
    }

    s.heldFirst = index
    s.onPreview?.(`${buttonName(index)}… (+ 2nd button or release)`)
    return true
  }

  // Release edge: releasing the first held button opens the brief double-tap window before committing a single bind.
  if (s.heldFirst === index) {
    s.heldFirst = null
    s.waitingDoubleBtn = index
    s.waitingDoubleUntil = nowMs + DOUBLE_TAP_MS
    s.onPreview?.(`${buttonName(index)}… (tap again for ×2)`)
    clearCaptureTimer(s)
    s.timer = setTimeout(() => {
      if (capture === s && s.waitingDoubleBtn === index) {
        finishCapture({ kind: 'single', button: index })
      }
    }, DOUBLE_TAP_MS)
  }
  return true
}

/** Deterministic clock tick for capture (used by the gamepad poller & tests). */
export function tickCapture(nowMs = performance.now()): void {
  const s = capture
  if (!s || s.waitingDoubleBtn === null) return
  if (nowMs >= s.waitingDoubleUntil) {
    finishCapture({ kind: 'single', button: s.waitingDoubleBtn })
  }
}

// Legacy single-edge helper kept for backwards compatibility (B clears immediately; bindable button commits single).
export function feedCapture(index: number): boolean {
  if (!capture) return false
  if (index === 1 && capture.allowClear) {
    finishCapture(null)
    return true
  }
  if (BINDABLE.has(index)) {
    finishCapture({ kind: 'single', button: index })
  }
  return true
}
