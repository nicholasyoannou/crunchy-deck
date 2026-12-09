import { describe, it, expect } from 'vitest'
import { parseKaras, matchKaraoke } from './karaoke.js'

// Trimmed from kara.moe's real search for Frieren (eid:anilist,154587).
const kara = (title: string, type: string, order: number | null, versions: string[], file: string) => ({
  titles: { qro: title, eng: title },
  titles_default_language: 'qro',
  songtypes: [{ name: type }],
  songorder: order,
  versions: versions.map((name) => ({ name })),
  hardsubbed_mediafile: file
})
const raw = {
  content: [
    kara('bliss', 'AUDIO', null, ['Full'], 'a.mp4'),
    kara('Anytime Anywhere', 'ED', null, ['Alternative'], 'b.mp4'),
    kara('Anytime Anywhere', 'ED', null, [], 'c.mp4'),
    kara('bliss', 'ED', null, [], 'd.mp4'),
    kara('Yûsha', 'MV', null, ['Full'], 'e.mp4'),
    kara('Haru', 'OP', 2, [], 'f.mp4'),
    kara('Yûsha', 'OP', 1, [], 'g.mp4'),
    kara('Broken', 'OP', 3, [], '../../etc/passwd'),
    kara('Zankyou Sanka', 'OP', null, ['Off Vocal'], 'h.mp4'),
    kara('Zankyou Sanka', 'OP', null, [], 'i.mp4'),
    kara('Late', 'ED', null, [], 'j.mp4')
  ]
}

describe('kara.moe karaoke', () => {
  const karas = parseKaras(raw)

  it('matches each opening/ending to its standard karaoke cut by song title', () => {
    expect(matchKaraoke({ type: 'OP', sequence: 1, title: 'Yuusha' }, karas)).toBe('https://kara.moe/hardsubs/g.mp4')
    expect(matchKaraoke({ type: 'ED', sequence: 1, title: 'Anytime Anywhere' }, karas)).toBe('https://kara.moe/hardsubs/c.mp4')
    expect(matchKaraoke({ type: 'ED', sequence: 1, title: 'bliss' }, karas)).toBe('https://kara.moe/hardsubs/d.mp4') // not the full-length audio
  })

  it('falls back to the number kara.moe gives an opening, and returns null when nothing fits', () => {
    expect(matchKaraoke({ type: 'OP', sequence: 2, title: 'Haru (TV Size)' }, karas)).toBe('https://kara.moe/hardsubs/f.mp4')
    expect(matchKaraoke({ type: 'ED', sequence: 2, title: 'Trace' }, karas)).toBeNull()
  })

  it('lets a title be one letter off, but not a short one', () => {
    expect(matchKaraoke({ type: 'OP', sequence: 1, title: 'Zankyou Zanka' }, karas)).toBe('https://kara.moe/hardsubs/i.mp4')
    expect(matchKaraoke({ type: 'ED', sequence: 3, title: 'Lane' }, karas)).toBeNull()
  })

  it('only keeps plain hardsub file names', () => {
    expect(karas.some((k) => k.video.includes('..'))).toBe(false)
    expect(parseKaras(null)).toEqual([])
  })
})
