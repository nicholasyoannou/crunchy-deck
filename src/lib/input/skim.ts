// Holding a skip trigger in the player skims, and the longer it is held the bigger each step gets.
// The gamepad poller marks the hold; the players scale their skip by skimMultiplier() and wait for
// the hold to end before seeking the video, so a long skim is one seek instead of many.
let heldSince: number | null = null

export function startSkim(now: number): void {
  heldSince = now
}

export function endSkim(): void {
  if (heldSince === null) return
  heldSince = null
  window.dispatchEvent(new CustomEvent('cr:skim-end'))
}

export const isSkimHeld = (): boolean => heldSince !== null

/** 1× for the first 1.5s of a hold, then 2×, 4× and finally 8× the skip interval per step. */
export function skimMultiplier(now = performance.now()): number {
  if (heldSince === null) return 1
  const held = now - heldSince
  return held < 1500 ? 1 : held < 3000 ? 2 : held < 4500 ? 4 : 8
}
