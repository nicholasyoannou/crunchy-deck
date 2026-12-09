import { writable, get } from 'svelte/store'

// Fullscreen player for openings and endings (AnimeThemes WebM files, played in our own <video>). Controller input
// arrives from commands.ts as 'cr:theme-cmd' events while it's open.
export interface ThemePlayerState {
  open: boolean
  src: string
  karaoke: string | null // the same song with its lyrics on screen (kara.moe), switched to with Y
  eyebrow: string // "Opening 1"
  title: string // the song
  subtitle: string // artists · episodes
  returnFocusId: string | null
}

const CLOSED: ThemePlayerState = { open: false, src: '', karaoke: null, eyebrow: '', title: '', subtitle: '', returnFocusId: null }

export const themePlayer = writable<ThemePlayerState>(CLOSED)

export function openThemePlayer(params: Omit<ThemePlayerState, 'open'>): void {
  themePlayer.set({ ...params, open: true })
}

export function closeThemePlayer(): void {
  const prev = get(themePlayer)
  themePlayer.set(CLOSED)
  if (prev.returnFocusId) {
    const id = prev.returnFocusId
    requestAnimationFrame(() => document.getElementById(id)?.focus())
  }
}

export const isThemePlayerOpen = (): boolean => get(themePlayer).open
