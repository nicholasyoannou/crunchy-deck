import { describe, it, expect } from 'vitest'
import { AUDIO_LANGUAGES, SUBTITLE_LANGUAGES, langLabel } from './languages'

describe('langLabel', () => {
  it('resolves common Crunchyroll audio and subtitle locales to display names', () => {
    expect(langLabel(AUDIO_LANGUAGES, 'ja-JP')).toBe('Japanese')
    expect(langLabel(AUDIO_LANGUAGES, 'en-US')).toBe('English (US)')
    expect(langLabel(AUDIO_LANGUAGES, 'es-419')).toBe('Español (América Latina)')
    expect(langLabel(AUDIO_LANGUAGES, 'hi-IN')).toBe('हिंदी')
    expect(langLabel(SUBTITLE_LANGUAGES, 'en-US')).toBe('English (US)')
    expect(langLabel(SUBTITLE_LANGUAGES, 'ja-JP')).toBe('Japanese')
    expect(langLabel(SUBTITLE_LANGUAGES, 'pt-BR')).toBe('Português (Brasil)')
  })

  it('handles Crunchyroll non-standard codes and extra stream locales without misreading regions', () => {
    expect(langLabel(SUBTITLE_LANGUAGES, 'ar-ME')).toBe('العربية')
    expect(langLabel(SUBTITLE_LANGUAGES, 'es-LA')).toBe('Español (América Latina)')
    expect(langLabel(AUDIO_LANGUAGES, 'en-IN')).toBe('English (India)')
    expect(langLabel(AUDIO_LANGUAGES, 'ta-IN')).toBe('தமிழ்')
    expect(langLabel(SUBTITLE_LANGUAGES, 'zh-TW')).toBe('中文 (繁體)')
    expect(langLabel(AUDIO_LANGUAGES, 'ja_JP')).toBe('Japanese')
  })

  it('returns the empty fallback when blank and falls back to Intl for unlisted locales', () => {
    expect(langLabel(SUBTITLE_LANGUAGES, '')).toBe('None')
    expect(langLabel(SUBTITLE_LANGUAGES, '', 'Off')).toBe('Off')
    expect(langLabel(AUDIO_LANGUAGES, 'nl-NL')).toMatch(/Dutch/i)
  })
})
