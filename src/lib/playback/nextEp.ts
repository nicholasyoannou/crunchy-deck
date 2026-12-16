import { writable } from 'svelte/store'

// Style of the in-player "Next episode" prompt, persisted in localStorage.
//  - 'full'    : thumbnail + "E{n} · {title}" (the default).
//  - 'minimal' : just "Next episode" + the episode number — no title, no thumbnail.
const KEY = 'cr.nextEpisodeStyle'
export type NextEpStyle = 'full' | 'minimal'

export function getNextEpStyle(): NextEpStyle {
  try {
    return localStorage.getItem(KEY) === 'minimal' ? 'minimal' : 'full'
  } catch {
    return 'full'
  }
}

export function setNextEpStyle(s: NextEpStyle): void {
  try {
    localStorage.setItem(KEY, s)
  } catch {
    /* ignore */
  }
}

// Settings › Playback › Auto-play next episode: automatically advance when an episode reaches the end. On by default.
const AUTO_NEXT_KEY = 'cr.autoNext'

export function getAutoNext(): boolean {
  try {
    return typeof localStorage === 'undefined' || localStorage.getItem(AUTO_NEXT_KEY) !== '0'
  } catch {
    return true
  }
}

export const autoNext = writable(getAutoNext())

export function setAutoNext(on: boolean): void {
  try {
    if (on) localStorage.removeItem(AUTO_NEXT_KEY)
    else localStorage.setItem(AUTO_NEXT_KEY, '0')
  } catch {
    /* ignore */
  }
  autoNext.set(on)
}

// What the player offers once the credits roll (Settings › Playback › At the credits):
//  - 'skip' : a Skip Outro button through the credits, then the Next episode card after them (the default).
//  - 'next' : the Next episode card from the start of the credits.
const CREDITS_KEY = 'cr.creditsAction'
export type CreditsAction = 'next' | 'skip'

export function getCreditsAction(): CreditsAction {
  try {
    return localStorage.getItem(CREDITS_KEY) === 'next' ? 'next' : 'skip'
  } catch {
    return 'skip'
  }
}

export function setCreditsAction(a: CreditsAction): void {
  try {
    localStorage.setItem(CREDITS_KEY, a)
  } catch {
    /* ignore */
  }
}

/** The prompt to show at `t` seconds: Skip Outro while in the credits (when that's the choice), Skip Preview while in
 *  a preview segment, else the Next episode card from the credits (or after them when skipping), or for the last 20s
 *  without credit times. */
export function endOfEpisodePrompt(
  t: number,
  duration: number,
  credits: { start: number; end: number } | null | undefined,
  action: CreditsAction,
  hasNext: boolean,
  preview?: { start: number; end: number } | null
): 'skip-outro' | 'skip-preview' | 'next' | null {
  if (credits && action === 'skip' && t >= credits.start && t < credits.end - 0.3) return 'skip-outro'
  if (preview && t >= preview.start && t < preview.end - 0.3) {
    if (action === 'skip' || !credits || t < credits.start) return 'skip-preview'
  }
  if (!hasNext) return null
  if (credits) return t >= (action === 'skip' ? credits.end - 0.3 : credits.start) ? 'next' : null
  return duration > 0 && t >= duration - 20 ? 'next' : null
}
