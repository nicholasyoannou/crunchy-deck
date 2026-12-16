import { writable } from 'svelte/store'

// Settings › Playback › Seek previews: show Crunchyroll's thumbnail of the scene while skimming. On by default.
const KEY = 'cr.seekPreviews'

function read(): boolean {
  try {
    return typeof localStorage === 'undefined' || localStorage.getItem(KEY) !== '0'
  } catch {
    return true
  }
}

export const seekPreviews = writable(read())

export function setSeekPreviews(on: boolean): void {
  try {
    if (on) localStorage.removeItem(KEY)
    else localStorage.setItem(KEY, '0')
  } catch {
    /* ignore storage quota / private mode */
  }
  seekPreviews.set(on)
}
