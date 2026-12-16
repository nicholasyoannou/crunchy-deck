import { beforeEach, describe, expect, it } from 'vitest'
import { get } from 'svelte/store'
import { autoNext, endOfEpisodePrompt, getAutoNext, getCreditsAction, setAutoNext, setCreditsAction } from './nextEp'

const credits = { start: 1300, end: 1390 } // a 1420s episode with a post-credits scene
const preview = { start: 1400, end: 1420 } // next-episode preview at the end

describe('what the player offers at the end of an episode', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  it('defaults auto-next episode to on and lets the user turn it off', () => {
    expect(getAutoNext()).toBe(true)
    setAutoNext(false)
    expect(getAutoNext()).toBe(false)
    expect(get(autoNext)).toBe(false)
    setAutoNext(true)
    expect(getAutoNext()).toBe(true)
    expect(get(autoNext)).toBe(true)
  })

  it('defaults At the credits to Skip outro instead of Next episode', () => {
    expect(getCreditsAction()).toBe('skip')
    setCreditsAction('next')
    expect(getCreditsAction()).toBe('next')
    setCreditsAction('skip')
    expect(getCreditsAction()).toBe('skip')
  })

  it('offers Skip Outro through the credits, then Next episode after them (and Skip Preview during previews)', () => {
    expect(endOfEpisodePrompt(1299, 1420, credits, 'skip', true, preview)).toBeNull()
    expect(endOfEpisodePrompt(1300, 1420, credits, 'skip', true, preview)).toBe('skip-outro')
    expect(endOfEpisodePrompt(1389, 1420, credits, 'skip', true, preview)).toBe('skip-outro')
    expect(endOfEpisodePrompt(1390, 1420, credits, 'skip', true, preview)).toBe('next')
    expect(endOfEpisodePrompt(1400, 1420, credits, 'skip', true, preview)).toBe('skip-preview')
    expect(endOfEpisodePrompt(1419, 1420, credits, 'skip', true, preview)).toBe('skip-preview')
  })

  it('shows the next-episode card from the start of the credits when Next episode is chosen', () => {
    expect(endOfEpisodePrompt(1299, 1420, credits, 'next', true, preview)).toBeNull()
    expect(endOfEpisodePrompt(1300, 1420, credits, 'next', true, preview)).toBe('next')
    expect(endOfEpisodePrompt(1410, 1420, credits, 'next', true, preview)).toBe('next')
  })

  it('still offers Skip Outro and Skip Preview on the last episode, with nothing to go on to', () => {
    expect(endOfEpisodePrompt(1300, 1420, credits, 'skip', false, preview)).toBe('skip-outro')
    expect(endOfEpisodePrompt(1395, 1420, credits, 'skip', false, preview)).toBeNull()
    expect(endOfEpisodePrompt(1405, 1420, credits, 'skip', false, preview)).toBe('skip-preview')
    expect(endOfEpisodePrompt(1300, 1420, credits, 'next', false, preview)).toBeNull()
  })

  it('offers Skip Preview when an episode has preview markers without credits, else falls back to the last 20s', () => {
    expect(endOfEpisodePrompt(1405, 1420, null, 'next', true, preview)).toBe('skip-preview')
    for (const action of ['next', 'skip'] as const) {
      expect(endOfEpisodePrompt(1399, 1420, null, action, true)).toBeNull()
      expect(endOfEpisodePrompt(1400, 1420, null, action, true)).toBe('next')
    }
  })
})
