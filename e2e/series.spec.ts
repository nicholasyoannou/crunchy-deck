import { test, expect, type Page } from '@playwright/test'

// A series page driven with a simulated controller. `window.cr` is a stand-in: a two-season show whose series
// trailer is Season 1's, and a Season 2 trailer found by the per-season lookup.

// `hold` keeps `window.cr.api.series()` (or `.episodes()`) waiting until the test calls `release()`, so the page can be
// driven while it is still showing its skeleton.
async function open(page: Page, path = '/series/S1', focused = '#hero-play', hold?: 'series' | 'episodes') {
  await page.addInitScript((hold?: 'series' | 'episodes') => {
    const w = window as any
    const ok = <T,>(data: T) => Promise.resolve({ ok: true, data })
    const no = async () => ({ ok: false, error: 'a stand-in' })
    const fallback = (t: any) => new Proxy(t, { get: (o, k) => (k in o ? o[k] : no) })
    w.__calls = [] as string[]
    w.__pads = [
      {
        id: 'Steam Deck Controller',
        index: 0,
        connected: true,
        mapping: 'standard',
        axes: [0, 0, 0, 0],
        buttons: Array.from({ length: 17 }, () => ({ pressed: false, touched: false, value: 0 }))
      }
    ]
    Object.defineProperty(navigator, 'getGamepads', { value: () => w.__pads })
    const seasons = [
      { id: 's1', season_number: 1, title: 'Season 1' },
      { id: 's2', season_number: 2, title: 'A Made-Up Show Season 2' }
    ]
    w.cr = new Proxy(
      {
        log: (m: string) => {
          if (String(m).startsWith('[cmd]')) ((w.__cmds ??= []) as string[]).push(String(m))
        },
        version: '0.0.0',
        steam: false,
        onWindowFocus: () => () => {},
        auth: fallback({ status: () => ok({ authenticated: true }) }),
        api: fallback({
          series: async () => {
            if (hold === 'series') await new Promise<void>((r) => (w.__releaseSeries = r))
            return ok({
              series: {
                id: 'S1',
                title: 'A Made-Up Show',
                description: 'A show.',
                content_provider: 'A Studio',
                series_metadata: {
                  maturity_ratings: ['TV-14'],
                  content_descriptors: ['Violence', 'Fear'],
                  audio_locales: ['ja-JP', 'en-US'],
                  subtitle_locales: ['en-US'],
                  tenant_categories: ['fantasy'],
                  season_count: 2,
                  episode_count: 38
                }
              },
              seasons,
              upNext: null
            })
          },
          themes: (anilistId: number) => {
            w.__calls.push(`themes:${anilistId}`)
            return ok([
              {
                title: 'A Made-Up Show',
                year: 2023,
                themes: [
                  { slug: 'OP1', type: 'OP', sequence: 1, title: 'Yuusha', artists: ['YOASOBI'], episodes: '1-16', spoiler: false, video: 'https://v.animethemes.moe/Test-OP1.webm', karaoke: 'https://kara.moe/hardsubs/Test-OP1.mp4' },
                  { slug: 'ED2', type: 'ED', sequence: 2, title: 'Late', artists: ['milet'], episodes: '28', spoiler: true, video: 'https://v.animethemes.moe/Test-ED2.webm', karaoke: null }
                ]
              },
              // AnimeThemes can list two entries under one title (Mushoku Tensei's Season 2 and its episode 0)
              {
                title: 'A Made-Up Show',
                year: 2023,
                themes: [
                  { slug: 'ED1', type: 'ED', sequence: 1, title: 'Bliss', artists: ['Someone'], episodes: '0', spoiler: false, video: 'https://v.animethemes.moe/Test2-ED1.webm', karaoke: null }
                ]
              }
            ])
          },
          // A watched-in-progress episode card (History uses the same card as Continue watching).
          history: () =>
            ok([
              {
                panel: {
                  type: 'episode',
                  id: 's2-e2',
                  title: 'Second of s2',
                  episode_metadata: { series_id: 'S1', series_title: 'A Made-Up Show', season_number: 2, episode_number: 2, duration_ms: 1_440_000 }
                },
                playhead: 754,
                fully_watched: false
              }
            ]),
          episodes: async (seasonId: string) => {
            if (hold === 'episodes') await new Promise<void>((r) => (w.__releaseEps = r))
            return ok(
              ['First', 'Second'].map((t, i) => ({ id: `${seasonId}-e${i + 1}`, title: `${t} of ${seasonId}`, episode_number: i + 1, season_number: seasonId === 's1' ? 1 : 2 }))
            )
          }
        }),
        // Just enough for the player to know what's playing (the video itself fails to load in a test).
        player: fallback({
          stream: (id: string) => {
            w.__calls.push(`stream:${id}`)
            return ok({
              accessToken: '', contentId: id, videoToken: '', licenseUrl: '', manifestUrl: 'https://example.invalid/m.mpd', hardSubs: {}, versions: [],
              meta: { title: 'Second of s2', seriesId: 'S1', seriesTitle: 'A Made-Up Show', seasonNumber: 2, episodeNumber: 2, durationMs: 1_440_000, maturityRating: null }
            })
          }
        }),
        trackers: fallback({
          resolveSeries: () =>
            ok({ trailer: { id: 'Iwr1aLEDpe4', site: 'youtube', url: 'u1', thumbnail: null }, anilistId: 154587, malId: null, trackedAniList: false, trackedMal: false })
        }),
        trailer: {
          season: (series: string, season: string, n: number) => {
            w.__calls.push(`season:${series}|${season}|${n}`)
            return ok({ id: 'n6HZo_33YaQ', site: 'youtube', url: 'u2', thumbnail: null })
          },
          open: async (id: string, title: string) => (w.__calls.push(`open:${id}|${title}`), true),
          command: (cmd: string) => w.__calls.push(`cmd:${cmd}`),
          close: () => w.__calls.push('close'),
          onClosed: () => () => {}
        },
        update: new Proxy({}, { get: () => () => undefined })
      },
      { get: (t, k) => (k in t ? (t as any)[k] : fallback({})) }
    )
  }, hold)
  await page.goto(path)
  if (!hold) await expect(page.locator(focused)).toBeFocused({ timeout: 60_000 })
}

async function press(page: Page, button: number) {
  const set = (pressed: boolean) =>
    page.evaluate(({ button, pressed }) => {
      ;(window as any).__pads[0].buttons[button] = { pressed, touched: pressed, value: Number(pressed) }
    }, { button, pressed })
  await set(true)
  await page.waitForTimeout(150)
  await set(false)
  await page.waitForTimeout(150)
}

test('L1/R1 switch seasons, and Watch trailer follows the selected season', async ({ page }) => {
  await open(page)
  await expect(page.locator('#ep-0')).toContainText('First of s1')

  await press(page, 5) // R1
  await expect(page.locator('#season-1')).toBeFocused()
  await expect(page.locator('#ep-0')).toContainText('First of s2')
  await press(page, 5) // R1 on the last season: stays put
  await expect(page.locator('#season-1')).toBeFocused()
  await press(page, 4) // L1
  await expect(page.locator('#season-0')).toBeFocused()
  await expect(page.locator('#ep-0')).toContainText('First of s1')

  // Season 1 selected: the series trailer.
  await page.locator('#hero-more').focus()
  await page.keyboard.press('Enter')
  await expect(page.locator('#series-opt-trailer')).toContainText('Play official trailer')
  await page.keyboard.press('Backspace')

  // Season 2 selected: that season's own trailer, looked up (once, by its title) when its chip was first picked, so
  // the drawer has it from the start.
  await press(page, 5)
  await expect(page.locator('#season-1')).toBeFocused()
  await page.locator('#hero-more').focus()
  await page.keyboard.press('Enter')
  await expect(page.locator('#series-opt-trailer .text-xs')).toHaveText('Season 2 trailer')
  expect(await page.evaluate(() => (window as any).__calls)).toEqual(['season:A Made-Up Show|A Made-Up Show Season 2|2'])
})

test('an episode card plays that episode where it was left; Back returns to the card, View opens its series on that season', async ({ page }) => {
  const streams = () => page.evaluate(() => (window as any).__calls.filter((c: string) => c.startsWith('stream:')).length)
  await open(page, '/history', '#hist-0')
  await page.keyboard.press('Enter') // A
  await expect(page).toHaveURL(/\/watch\/s2-e2\?t=754$/)
  await expect.poll(streams).toBe(1)
  await press(page, 1) // B: back where it was
  await expect(page).toHaveURL(/\/history$/)

  await expect(page.locator('#hist-0')).toBeFocused()
  await page.keyboard.press('Enter')
  await expect.poll(streams).toBe(2)
  await press(page, 8) // View (⧉): the show's series page, on the season of what's playing
  await expect(page).toHaveURL(/\/series\/S1$/)
  await expect(page.locator('#ep-1')).toBeFocused({ timeout: 15_000 })
  await expect(page.locator('#ep-1')).toContainText('Second of s2')
  await expect(page.locator('#season-1')).toHaveClass(/bg-brand/)
  await press(page, 1) // B: the player was replaced, so back to History
  await expect(page).toHaveURL(/\/history$/)
})

test('Back from an episode played on the series page reopens it on that season, with the episode selected', async ({ page }) => {
  await open(page)
  await press(page, 5) // R1: Season 2
  await expect(page.locator('#ep-1')).toContainText('Second of s2')
  await page.locator('#ep-1').focus()
  await page.keyboard.press('Enter')
  await expect(page).toHaveURL(/\/watch\/s2-e2/)
  await expect.poll(() => page.evaluate(() => (window as any).__calls)).toContain('stream:s2-e2')
  await press(page, 1) // B
  await expect(page).toHaveURL(/\/series\/S1$/)
  await expect(page.locator('#ep-1')).toBeFocused({ timeout: 15_000 })
  await expect(page.locator('#season-1')).toHaveClass(/bg-brand/)
})

test('the trailer plays fullscreen with the controller forwarded to it, and B gives focus back', async ({ page }) => {
  await open(page)
  await page.locator('#hero-more').focus()
  await page.keyboard.press('Enter')
  await page.locator('#series-opt-trailer').focus()
  await page.keyboard.press('Enter')
  await expect(page.locator('#trailer-overlay')).toBeVisible()
  await expect.poll(() => page.evaluate(() => (window as any).__calls)).toContain('open:Iwr1aLEDpe4|A Made-Up Show')

  await page.keyboard.press('Enter') // A
  await page.keyboard.press('ArrowRight')
  await press(page, 4) // L1
  await page.keyboard.press('ArrowUp')
  const cmds = (await page.evaluate(() => (window as any).__calls)).filter((c: string) => c.startsWith('cmd:'))
  expect(cmds).toEqual(['cmd:toggle', 'cmd:forward', 'cmd:back', 'cmd:show'])

  await page.keyboard.press('Backspace') // B
  await expect(page.locator('#trailer-overlay')).toHaveCount(0)
  expect(await page.evaluate(() => (window as any).__calls)).toContain('close')
  await expect(page.locator('#hero-more')).toBeFocused() // the controller has somewhere to start again
  await page.keyboard.press('ArrowLeft')
  await expect(page.locator('#hero-play')).toBeFocused()
})

test('Series info is its own page: details, trailers per season, and openings and endings that play fullscreen', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 520 }) // short enough that the trailers start below the fold
  await page.route('**/*.{webm,mp4}', (r) => r.abort()) // never reach the real AnimeThemes or kara.moe in a test
  await open(page)
  await page.locator('#hero-more').focus()
  await page.keyboard.press('Enter')
  await page.locator('#series-opt-info').focus()
  await page.keyboard.press('Enter')

  await expect(page).toHaveURL(/\/series\/S1\/info$/)
  await expect(page.locator('#series-info h1')).toHaveText('A Made-Up Show')
  // It opens at the top (title and description), not scrolled down to the first trailer; Down goes there, Up comes back.
  const scrolled = () => page.locator('#series-info').evaluate((e) => e.scrollTop)
  await expect(page.locator('#info-trailer-0')).toBeVisible()
  await page.waitForTimeout(400)
  expect(await scrolled()).toBe(0)
  await expect(page.locator('#info-top')).toBeFocused()
  await press(page, 13) // Down
  await expect(page.locator('#info-trailer-0')).toBeFocused()
  await expect.poll(scrolled).toBeGreaterThan(0)
  await press(page, 12) // Up
  await expect(page.locator('#info-top')).toBeFocused()
  await expect(page.locator('#info-top')).toHaveCSS('outline-color', 'rgba(0, 0, 0, 0)') // no ring around the details
  await expect.poll(scrolled).toBe(0)
  await expect(page.locator('#series-info')).toContainText('14+')
  await expect(page.locator('#series-info')).toContainText('Violence · Fear')
  await expect(page.locator('#info-trailer-0')).toContainText('Season 1 trailer')
  await expect(page.locator('#info-trailer-1')).toContainText('Season 2 trailer')
  await expect(page.locator('#info-theme-0-0')).toContainText('Yuusha')
  await expect(page.locator('#info-theme-0-0')).toContainText('Karaoke')
  await expect(page.locator('#info-theme-0-1')).toContainText('Spoiler') // spoiler-free mode is off
  await expect(page.locator('#info-theme-1-0')).toContainText('Bliss') // a second group with the same title still renders
  await expect(page.locator('#info-theme-0-1')).not.toContainText('Karaoke')
  await expect(page.locator('#series-info')).toContainText('karaoke from kara.moe')
  expect(await page.evaluate(() => (window as any).__calls)).toContain('themes:154587')

  await page.locator('#info-theme-0-0').focus()
  await page.keyboard.press('Enter')
  await expect(page.locator('#theme-player')).toBeVisible()
  await expect(page.locator('#theme-player')).toContainText('Opening 1')
  await expect(page.locator('#theme-player video')).toHaveAttribute('src', 'https://v.animethemes.moe/Test-OP1.webm')
  const cmds: string[] = []
  await page.exposeFunction('__themeCmd', (c: string) => cmds.push(c))
  await page.evaluate(() => window.addEventListener('cr:theme-cmd', (e) => (window as any).__themeCmd((e as CustomEvent).detail)))
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('Enter')
  await expect.poll(() => cmds).toEqual(['forward', 'toggle'])

  // Y swaps to the karaoke version and back.
  const video = page.locator('#theme-player video')
  await expect(page.locator('#theme-player')).toContainText('Karaoke')
  await press(page, 3) // Y
  await expect(video).toHaveAttribute('src', 'https://kara.moe/hardsubs/Test-OP1.mp4')
  await expect(page.locator('#theme-karaoke-badge')).toBeVisible()
  await expect(page.locator('#theme-player')).toContainText('Original')
  await page.keyboard.press('y')
  await expect(video).toHaveAttribute('src', 'https://v.animethemes.moe/Test-OP1.webm')
  await expect(page.locator('#theme-karaoke-badge')).toHaveCount(0)
  await page.keyboard.press('Backspace')
  await expect(page.locator('#theme-player')).toHaveCount(0)
  await expect(page.locator('#info-theme-0-0')).toBeFocused()

  await page.keyboard.press('Backspace') // B: back to the series
  await expect(page).toHaveURL(/\/series\/S1$/)
})

// Like press(), but keeps the button held until the gamepad poller has dispatched the command (logged as `[cmd] ...`),
// so parallel workers on a busy machine can't skip over a fixed-length press.
async function pressAndWait(page: Page, button: number) {
  const set = (pressed: boolean) =>
    page.evaluate(({ button, pressed }) => {
      ;(window as any).__pads[0].buttons[button] = { pressed, touched: pressed, value: Number(pressed) }
    }, { button, pressed })
  const dispatched = () => page.evaluate(() => ((window as any).__cmds ?? []).length as number)
  const before = await dispatched()
  await set(true)
  await expect.poll(dispatched, { timeout: 5000 }).toBeGreaterThan(before)
  await set(false)
  await page.waitForTimeout(150)
}

async function release(page: Page, name: '__releaseSeries' | '__releaseEps') {
  await expect.poll(() => page.evaluate((n) => typeof (window as any)[n] === 'function', name)).toBe(true)
  await page.evaluate((n) => (window as any)[n](), name)
}
const contentFocusables = (page: Page) => page.locator('#app-content [data-focusable]').count()

test('Down pressed while the series skeleton has nothing focusable is applied once the page is up', async ({ page }) => {
  await open(page, '/series/S1', '#hero-play', 'series')
  await expect.poll(() => contentFocusables(page)).toBe(0)
  await pressAndWait(page, 13) // Down
  await release(page, '__releaseSeries')
  await expect(page.locator('#ep-0')).toBeVisible()
  // Without the fix this lands on #hero-play: the press was dropped.
  await expect(page.locator('#season-0')).toBeFocused()
})

test('no controller input while loading: the series page still opens on its first element', async ({ page }) => {
  await open(page, '/series/S1', '#hero-play', 'series')
  await expect.poll(() => contentFocusables(page)).toBe(0)
  await release(page, '__releaseSeries')
  await expect(page.locator('#hero-play')).toBeFocused()
})

test('Down pressed while the episodes are skeleton-loading is not reset when they arrive', async ({ page }) => {
  await open(page, '/series/S1', '#hero-play', 'episodes')
  await expect(page.locator('#hero-play')).toBeFocused()
  await pressAndWait(page, 13) // Down: hero -> first season chip
  await expect(page.locator('#season-0')).toBeFocused()
  await release(page, '__releaseEps')
  await expect(page.locator('#ep-0')).toBeVisible()
  // Without the fix the page's own initial focus pulls it back to #hero-play.
  await page.waitForTimeout(300)
  await expect(page.locator('#season-0')).toBeFocused()
})

test('R1 pressed while the series skeleton has nothing focusable switches season once the page is up', async ({ page }) => {
  await open(page, '/series/S1', '#hero-play', 'series')
  await expect.poll(() => contentFocusables(page)).toBe(0)
  await pressAndWait(page, 5) // R1
  await release(page, '__releaseSeries')
  await expect(page.locator('#ep-0')).toBeVisible()
  await expect(page.locator('#ep-0')).toContainText('First of s2')
  await expect(page.locator('#season-1')).toBeFocused()
})

test('Left pressed while the series skeleton is up opens the side menu and is not replayed later', async ({ page }) => {
  await open(page, '/series/S1', '#hero-play', 'series')
  await expect.poll(() => contentFocusables(page)).toBe(0)
  await pressAndWait(page, 14) // Left
  await expect(page.locator('nav')).toBeVisible()
  await pressAndWait(page, 1) // B: close the menu
  await expect(page.locator('nav')).toHaveCount(0)
  await release(page, '__releaseSeries')
  await expect(page.locator('#ep-0')).toBeVisible()
  await page.waitForTimeout(300)
  await expect(page.locator('nav')).toHaveCount(0)
  await expect(page.locator('#hero-play')).toBeFocused()
})
