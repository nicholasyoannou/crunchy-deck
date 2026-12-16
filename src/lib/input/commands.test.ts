import { describe, expect, it, vi } from 'vitest'
import { dispatchCommand, shouldConfirmExitOnBack } from './commands'
import { closeNav } from '$lib/nav/overlays'

describe('dispatchCommand', () => {
  it('announces every command as cr:command so players keep their controls showing while navigating', () => {
    const seen: string[] = []
    const onCommand = (e: Event) => seen.push((e as CustomEvent<string>).detail)
    window.addEventListener('cr:command', onCommand)
    try {
      dispatchCommand('left')
      dispatchCommand('down')
      dispatchCommand('confirm')
    } finally {
      window.removeEventListener('cr:command', onCommand)
    }
    expect(seen).toEqual(['left', 'down', 'confirm'])
  })

  it('opens the Audio & Subtitles menu when ☰ or X is pressed in a player, and nowhere else', () => {
    const opened = vi.fn()
    closeNav() // with the side menu open, ☰ closes it first
    window.addEventListener('cr:player-options', opened)
    try {
      history.replaceState({}, '', '/watch/G123')
      dispatchCommand('menu')
      dispatchCommand('options')
      history.replaceState({}, '', '/watch/offline/G123')
      dispatchCommand('menu')
      dispatchCommand('options')
      history.replaceState({}, '', '/watchlist')
      dispatchCommand('options')
    } finally {
      window.removeEventListener('cr:player-options', opened)
      history.replaceState({}, '', '/')
    }
    expect(opened).toHaveBeenCalledTimes(4)
  })
})

describe('shouldConfirmExitOnBack', () => {
  it('opens exit confirm on top-level entry routes', () => {
    expect(shouldConfirmExitOnBack('/')).toBe(true)
    expect(shouldConfirmExitOnBack('/home')).toBe(true)
    expect(shouldConfirmExitOnBack('/login')).toBe(true)
    expect(shouldConfirmExitOnBack('/profiles', '')).toBe(true)
  })

  it('uses history.back() for in-app profile switching and profile sub-views', () => {
    expect(shouldConfirmExitOnBack('/profiles', '?pick=1')).toBe(false)
    expect(shouldConfirmExitOnBack('/profiles', '?new=1')).toBe(false)
    expect(shouldConfirmExitOnBack('/profiles', '?edit=p1')).toBe(false)
    expect(shouldConfirmExitOnBack('/profiles', '?pin=p1')).toBe(false)
    expect(shouldConfirmExitOnBack('/settings', '')).toBe(false)
    expect(shouldConfirmExitOnBack('/series/G123', '')).toBe(false)
  })
})
