import { describe, it, expect } from 'vitest'
import { parseSponsorBlockResponse } from './sponsorBlock.js'

describe('parseSponsorBlockResponse', () => {
  it('filters to the target videoId, maps labels/colors, ignores poi/full, and sorts by start', () => {
    const segs = parseSponsorBlockResponse('Iwr1aLEDpe4', [
      {
        videoID: 'OTHER123456',
        segments: [{ category: 'sponsor', actionType: 'skip', segment: [10, 20] }]
      },
      {
        videoID: 'Iwr1aLEDpe4',
        segments: [
          { category: 'outro', actionType: 'skip', segment: [92.7, 110.7] },
          { category: 'intro', actionType: 'skip', segment: [0, 2.5] },
          { category: 'sponsor', actionType: 'poi', segment: [50, 50] },
          { category: 'selfpromo', actionType: 'mute', segment: [40, 48] },
          { category: 'unknown_cat', actionType: 'skip', segment: [5, 10] }
        ]
      }
    ])
    expect(segs).toEqual([
      { category: 'intro', label: 'Intro', color: '#fbbf24', start: 0, end: 2.5 },
      { category: 'selfpromo', label: 'Self-promo', color: '#facc15', start: 40, end: 48 },
      { category: 'outro', label: 'Outro', color: '#38bdf8', start: 92.7, end: 110.7 }
    ])
  })

  it('returns empty array on malformed or empty responses', () => {
    expect(parseSponsorBlockResponse('abc12345678', null)).toEqual([])
    expect(parseSponsorBlockResponse('abc12345678', [])).toEqual([])
  })
})
