import { writable } from 'svelte/store'

// Settings › Playback › Seek previews: show Crunchyroll's thumbnail of the scene while skimming. Off until turned on.
const KEY = 'cr.seekPreviews'

function read(): boolean {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(KEY) === '1'
  } catch {
    return false
  }
}

export const seekPreviews = writable(read())

export function setSeekPreviews(on: boolean): void {
  try {
    if (on) localStorage.setItem(KEY, '1')
    else localStorage.removeItem(KEY)
  } catch {
    /* ignore storage quota / private mode */
  }
  seekPreviews.set(on)
}
