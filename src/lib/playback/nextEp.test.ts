import { describe, expect, it } from 'vitest'
import { endOfEpisodePrompt } from './nextEp'

const credits = { start: 1300, end: 1390 } // a 1420s episode with a post-credits scene

describe('what the player offers at the end of an episode', () => {
  it('shows the next-episode card from the start of the credits by default', () => {
    expect(endOfEpisodePrompt(1299, 1420, credits, 'next', true)).toBeNull()
    expect(endOfEpisodePrompt(1300, 1420, credits, 'next', true)).toBe('next')
    expect(endOfEpisodePrompt(1410, 1420, credits, 'next', true)).toBe('next')
  })

  it('offers Skip Outro through the credits, then the next-episode card after them, when that is the choice', () => {
    expect(endOfEpisodePrompt(1299, 1420, credits, 'skip', true)).toBeNull()
    expect(endOfEpisodePrompt(1300, 1420, credits, 'skip', true)).toBe('skip-outro')
    expect(endOfEpisodePrompt(1389, 1420, credits, 'skip', true)).toBe('skip-outro')
    expect(endOfEpisodePrompt(1390, 1420, credits, 'skip', true)).toBe('next')
  })

  it('still offers Skip Outro on the last episode, with nothing to go on to', () => {
    expect(endOfEpisodePrompt(1300, 1420, credits, 'skip', false)).toBe('skip-outro')
    expect(endOfEpisodePrompt(1395, 1420, credits, 'skip', false)).toBeNull()
    expect(endOfEpisodePrompt(1300, 1420, credits, 'next', false)).toBeNull()
  })

  it('falls back to the last 20 seconds when the credits have no times', () => {
    for (const action of ['next', 'skip'] as const) {
      expect(endOfEpisodePrompt(1399, 1420, null, action, true)).toBeNull()
      expect(endOfEpisodePrompt(1400, 1420, null, action, true)).toBe('next')
    }
  })
})
