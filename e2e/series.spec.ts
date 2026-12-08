import { test, expect, type Page } from '@playwright/test'

// A series page driven with a simulated controller. `window.cr` is a stand-in: a two-season show whose series
// trailer is Season 1's, and a Season 2 trailer found by the per-season lookup.

async function open(page: Page) {
  await page.addInitScript(() => {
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
        log: () => {},
        version: '0.0.0',
        steam: false,
        onWindowFocus: () => () => {},
        auth: fallback({ status: () => ok({ authenticated: true }) }),
        api: fallback({
          series: () => ok({ series: { id: 'S1', title: 'A Made-Up Show', description: 'A show.' }, seasons, upNext: null }),
          episodes: (seasonId: string) =>
            ok([{ id: `${seasonId}-e1`, title: `First of ${seasonId}`, episode_number: 1, season_number: seasonId === 's1' ? 1 : 2 }])
        }),
        trackers: fallback({
          resolveSeries: () =>
            ok({ trailer: { id: 'Iwr1aLEDpe4', site: 'youtube', url: 'u1', thumbnail: null }, anilistId: null, malId: null, trackedAniList: false, trackedMal: false })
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
  })
  await page.goto('/series/S1')
  await expect(page.locator('#hero-play')).toBeFocused({ timeout: 60_000 })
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

  // Season 1 selected: the series trailer, no per-season lookup.
  await page.locator('#hero-more').focus()
  await page.keyboard.press('Enter')
  await expect(page.locator('#series-opt-trailer')).toContainText('Play official trailer')
  await page.keyboard.press('Backspace')
  expect(await page.evaluate(() => (window as any).__calls)).toEqual([])

  // Season 2 selected: that season's own trailer, looked up by its title.
  await press(page, 5)
  await expect(page.locator('#season-1')).toBeFocused()
  await page.locator('#hero-more').focus()
  await page.keyboard.press('Enter')
  await expect(page.locator('#series-opt-trailer .text-xs')).toHaveText('Season 2 trailer')
  expect(await page.evaluate(() => (window as any).__calls)).toEqual(['season:A Made-Up Show|A Made-Up Show Season 2|2'])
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
