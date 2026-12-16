import { describe, expect, it } from 'vitest'
import { sessionAudio, sessionSubtitle } from './sessionLanguage'

const has = (...locales: string[]) => (l: string) => locales.includes(l)

describe('audio and subtitles picked in the player', () => {
  it('carry on to the next episode when it offers them', () => {
    expect(sessionAudio('en-US', 'ja-JP', has('ja-JP', 'en-US'))).toBe('en-US')
    expect(sessionSubtitle('de-DE', has('en-US', 'de-DE'), 'en-US')).toBe('de-DE')
  })

  it("fall back to the profile's preferences when the episode doesn't offer them", () => {
    expect(sessionAudio('de-DE', 'ja-JP', has('ja-JP', 'en-US'))).toBe('ja-JP')
    expect(sessionAudio('de-DE', 'fr-FR', has('ja-JP'))).toBeNull()
    expect(sessionSubtitle('de-DE', has('en-US'), 'en-US')).toBe('en-US')
  })

  it('keep subtitles off for the rest of the session once turned off', () => {
    expect(sessionSubtitle('off', has('en-US'), 'en-US')).toBe('off')
  })

  it("use the profile's preferences until something is picked", () => {
    expect(sessionAudio(null, 'ja-JP', has('ja-JP', 'en-US'))).toBe('ja-JP')
    expect(sessionSubtitle(null, has('en-US'), 'en-US')).toBe('en-US')
  })
})
