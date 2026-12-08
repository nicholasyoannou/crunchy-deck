import { buttonToCommand, type NavCommand } from './gamepad'

// User-rebindable gamepad buttons for in-player skip and episode switching, persisted in localStorage.
// Defaults: skip back/forward = L2/R2 (so Steam+R1 screenshot chord never triggers a skip);
// next/previous episode = unbound (null) until the user assigns a button.
// Only non-nav buttons (shoulders, triggers, Y, stick clicks) are bindable so A/B/X/D-pad/Menu stay safe.
const KEY_FWD = 'cr.bind.skipForward'
const KEY_BACK = 'cr.bind.skipBack'
const KEY_NEXT_EP = 'cr.bind.nextEpisode'
const KEY_PREV_EP = 'cr.bind.prevEpisode'
export const DEFAULT_SKIP_FORWARD = 7 // R2
export const DEFAULT_SKIP_BACK = 6 // L2

// Non-nav buttons safe to bind: Y (3), L1 (4), R1 (5), L2 (6), R2 (7), L3 (10), R3 (11).
export const BINDABLE = new Set([3, 4, 5, 6, 7, 10, 11])

function readRequired(key: string, def: number): number {
  try {
    const raw = localStorage.getItem(key)
    if (raw === null) return def
    const v = Number(raw)
    return BINDABLE.has(v) ? v : def
  } catch {
    return def
  }
}

function readOptional(key: string): number | null {
  try {
    const raw = localStorage.getItem(key)
    if (raw === null || raw === '') return null
    const v = Number(raw)
    return BINDABLE.has(v) ? v : null
  } catch {
    return null
  }
}

function writeOptional(key: string, i: number | null): void {
  try {
    if (i === null) {
      localStorage.removeItem(key)
      return
    }
    if (!BINDABLE.has(i)) return
    localStorage.setItem(key, String(i))
  } catch {
    /* ignore */
  }
}

export const getSkipForwardBtn = (): number => readRequired(KEY_FWD, DEFAULT_SKIP_FORWARD)
export const getSkipBackBtn = (): number => readRequired(KEY_BACK, DEFAULT_SKIP_BACK)
export const getNextEpisodeBtn = (): number | null => readOptional(KEY_NEXT_EP)
export const getPrevEpisodeBtn = (): number | null => readOptional(KEY_PREV_EP)

export function setSkipForwardBtn(i: number): void {
  if (!BINDABLE.has(i)) return
  try {
    localStorage.setItem(KEY_FWD, String(i))
    if (getNextEpisodeBtn() === i) localStorage.removeItem(KEY_NEXT_EP)
    if (getPrevEpisodeBtn() === i) localStorage.removeItem(KEY_PREV_EP)
  } catch {
    /* ignore */
  }
}
export function setSkipBackBtn(i: number): void {
  if (!BINDABLE.has(i)) return
  try {
    localStorage.setItem(KEY_BACK, String(i))
    if (getNextEpisodeBtn() === i) localStorage.removeItem(KEY_NEXT_EP)
    if (getPrevEpisodeBtn() === i) localStorage.removeItem(KEY_PREV_EP)
  } catch {
    /* ignore */
  }
}
export function setNextEpisodeBtn(i: number | null): void {
  writeOptional(KEY_NEXT_EP, i)
  if (i !== null && getPrevEpisodeBtn() === i) writeOptional(KEY_PREV_EP, null)
}
export function setPrevEpisodeBtn(i: number | null): void {
  writeOptional(KEY_PREV_EP, i)
  if (i !== null && getNextEpisodeBtn() === i) writeOptional(KEY_NEXT_EP, null)
}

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

// Resolve a gamepad button index to a command. Nav map FIRST (A/B/X/D-pad/Menu ALWAYS keep their
// action), then optional episode binds (only active in the player), then user skip binds.
export function resolveButton(i: number): NavCommand | null {
  const nav = buttonToCommand(i)
  if (nav) return nav
  if (i === getNextEpisodeBtn()) return 'nextEpisode'
  if (i === getPrevEpisodeBtn()) return 'prevEpisode'
  if (i === getSkipForwardBtn()) return 'next'
  if (i === getSkipBackBtn()) return 'prev'
  return null
}

// One-shot "press a button to bind it" capture. While armed the poller routes the next button
// rising-edge here (consuming it, so it doesn't fire a command). Only BINDABLE buttons bind;
// when allowClear is true, pressing B (1) passes null to unbind.
let captureCb: ((index: number | null) => void) | null = null
let captureAllowClear = false
export function armButtonCapture(cb: (index: number | null) => void, allowClear = false): void {
  captureCb = cb
  captureAllowClear = allowClear
}
export function cancelButtonCapture(): void {
  captureCb = null
  captureAllowClear = false
}
// Returns true if the press was consumed by an armed capture.
export function feedCapture(index: number): boolean {
  if (!captureCb) return false
  if (captureAllowClear && index === 1) {
    const cb = captureCb
    captureCb = null
    captureAllowClear = false
    cb(null)
    return true
  }
  if (BINDABLE.has(index)) {
    const cb = captureCb
    captureCb = null
    captureAllowClear = false
    cb(index)
  }
  return true // swallow every press while capturing (non-bindable ones just keep waiting)
}
