import { test, expect } from '@playwright/test'

// Homepage skeleton loading navigation: holding Down while lower rows are still skeleton-loading
// must wait for the loading row instead of scrolling past skeletons or skipping over them.

test('holding Down on Home waits for skeleton rows instead of scrolling past or skipping them', async ({ page }) => {
  await page.addInitScript(() => {
    const w = window as any
    const ok = <T,>(data: T) => Promise.resolve({ ok: true, data })
    const no = async () => ({ ok: false, error: 'stand-in' })
    const fallback = (base: Record<string, unknown>) =>
      new Proxy(base, { get: (t, k) => (k in t ? t[k as keyof typeof t] : no) })

    const makeItems = (prefix: string) =>
      [1, 2, 3].map((n) => ({
        id: `${prefix}-${n}`,
        title: `${prefix} Show ${n}`,
        type: 'series',
        images: {}
      }))

    const rows = [
      { title: 'Row Zero', link: '/row/0' },
      { title: 'Row One', link: '/row/1' },
      { title: 'Row Two', link: '/row/2' },
      { title: 'Row Three', link: '/row/3' },
      { title: 'Row Four', link: '/row/4' },
      { title: 'Row Five', link: '/row/5' },
      { title: 'Row Six', link: '/row/6' }
    ]

    w.__heldRows = {} as Record<string, () => void>

    w.cr = new Proxy(
      {
        log: () => {},
        version: '0.0.0',
        steam: false,
        onWindowFocus: () => () => {},
        cdm: { ready: async () => true },
        auth: fallback({ status: () => ok({ authenticated: true }) }),
        account: fallback({ getPrefs: () => ok({}) }),
        api: fallback({
          home: () =>
            ok({
              feed: {},
              heroCards: [],
              heroItems: [{ id: 'HERO1', title: 'Featured Hero', description: 'Hero desc', images: {} }],
              rows
            }),
          row: async (desc: { title: string; link?: string }) => {
            // Keep Row One and Row Three..Six pending until released; let Row Zero and Row Two load immediately.
            if (desc.link !== '/row/0' && desc.link !== '/row/2') {
              await new Promise<void>((r) => {
                w.__heldRows[desc.link ?? desc.title] = r
              })
            }
            return ok(makeItems(desc.title))
          }
        }),
        downloads: fallback({ snapshot: () => ok({ available: false, items: [], consent: null, settings: { dir: '', maxHeight: 1080 } }), onChange: () => () => {} }),
        update: new Proxy({}, { get: () => () => undefined })
      },
      { get: (t, k) => (k in t ? (t as any)[k] : fallback({})) }
    )
  })

  await page.goto('/home')
  // Wait for Row Zero and Row Two to load while Row One stays skeleton-loading.
  await expect(page.locator('#r0i0')).toBeVisible({ timeout: 60_000 })
  await expect(page.locator('#r2i0')).toBeVisible()
  await expect(page.locator('#r1i0')).toHaveCount(0)

  // First Down on fresh Home focuses Row Zero (#r0i0).
  await page.keyboard.press('ArrowDown')
  await expect(page.locator('#r0i0')).toBeFocused()
  const scrollBefore = await page.locator('#app-content > div').evaluate((el) => el.scrollTop)

  // Repeated Down presses while Row One is skeleton-loading must neither skip to Row Two nor scroll away.
  for (let i = 0; i < 6; i++) {
    await page.keyboard.press('ArrowDown')
  }
  await page.waitForTimeout(200)
  await expect(page.locator('#r0i0')).toBeFocused()
  const scrollDuring = await page.locator('#app-content > div').evaluate((el) => el.scrollTop)
  expect(Math.abs(scrollDuring - scrollBefore)).toBeLessThan(10)

  // Release Row One: Down now moves cleanly to Row One, then Row Two.
  await page.evaluate(() => (window as any).__heldRows['/row/1']?.())
  await expect(page.locator('#r1i0')).toBeVisible()
  await page.keyboard.press('ArrowDown')
  await expect(page.locator('#r1i0')).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await expect(page.locator('#r2i0')).toBeFocused()

  // Row Three is still skeleton-loading below Row Two: pressing Down on Row Two must NOT scroll to the bottom sentinel.
  await page.waitForTimeout(250)
  const scrollAtRow2 = await page.locator('#app-content > div').evaluate((el) => el.scrollTop)
  for (let i = 0; i < 5; i++) {
    await page.keyboard.press('ArrowDown')
  }
  await page.waitForTimeout(250)
  await expect(page.locator('#r2i0')).toBeFocused()
  const scrollAfterHold = await page.locator('#app-content > div').evaluate((el) => el.scrollTop)
  expect(Math.abs(scrollAfterHold - scrollAtRow2)).toBeLessThan(10)
})
