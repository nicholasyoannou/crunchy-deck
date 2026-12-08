import { describe, expect, it, vi } from 'vitest'

vi.mock('./client.js', () => ({
  CR: {
    API: 'https://www.crunchyroll.com',
    WEB: 'https://www.crunchyroll.com'
  },
  crFetch: vi.fn()
}))

vi.mock('./auth.js', () => ({
  accessToken: vi.fn(),
  accountId: vi.fn(() => 'acct-123')
}))

import { extractFragmentRows } from './home'

describe('extractFragmentRows', () => {
  it('extracts PersonalizedCollection, History, Watchlist, and Recent rows from /f/v1/home', () => {
    const fragment = {
      children: [
        {
          type: 'PersonalizedCollection',
          props: {
            title: 'Trending in the UK',
            link: '/v1/personalization?vendor=thinkanalytics&collectionId=trending_uk'
          }
        },
        {
          type: 'HistoryCollection',
          props: { title: 'Continue Watching' }
        },
        {
          type: 'WatchlistCollection',
          props: { title: 'Your Watchlist' }
        },
        {
          type: 'PersonalizedCollection',
          props: {
            title: 'October 2026 Simulcasts',
            link: '/v1/personalization?vendor=editorial&collectionId=oct_2026'
          }
        },
        {
          type: 'RecentEpisodesCollection',
          props: { title: 'New Episodes' }
        }
      ]
    }

    const rows = extractFragmentRows(fragment, 'acct-123', 'ja-JP', 'en-US')
    expect(rows.map((r) => r.title)).toEqual([
      'Trending in the UK',
      'Continue Watching',
      'Your Watchlist',
      'October 2026 Simulcasts',
      'New Episodes'
    ])
    expect(rows[0].link).toContain('https://www.crunchyroll.com/personalization/v2/personalization?')
    expect(rows[0].link).toContain('profileId=acct-123')
    expect(rows[0].link).toContain('collectionId=trending_uk')
    expect(rows[0].link).toContain('preferred_audio_language=ja-JP')
    expect(rows[1].kind).toBe('history')
    expect(rows[1].link).toContain('/content/v2/discover/acct-123/history')
    expect(rows[2].link).toContain('/content/v2/discover/acct-123/watchlist')
    expect(rows[4].kind).toBe('recent_episodes')
  })
})
