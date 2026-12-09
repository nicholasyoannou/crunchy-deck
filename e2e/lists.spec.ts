import { test, expect, type Page } from '@playwright/test'

// My Lists (Watchlist | Crunchylists), driven with the keyboard as the D-pad is. `window.cr` is a stand-in:
// an empty watchlist and two Crunchylists.

async function open(page: Page) {
  await page.addInitScript(() => {
    const w = window as any
    const ok = <T,>(data: T) => Promise.resolve({ ok: true, data })
    const no = async () => ({ ok: false, error: 'a stand-in' })
    const fallback = (t: any) => new Proxy(t, { get: (o, k) => (k in o ? o[k] : no) })
    w.cr = new Proxy(
      {
        log: () => {},
        version: '0.0.0',
        steam: false,
        onWindowFocus: () => () => {},
        auth: fallback({ status: () => ok({ authenticated: true }) }),
        api: fallback({
          watchlist: () => ok([]),
          lists: () => ok([{ id: 'l1', title: 'Favourites', total: 3 }, { id: 'l2', title: 'Later', total: 1 }])
        }),
        update: new Proxy({}, { get: () => () => undefined })
      },
      { get: (t, k) => (k in t ? (t as any)[k] : fallback({})) }
    )
  })
  await page.goto('/watchlist')
  await expect(page.locator('#tab-watchlist')).toBeFocused({ timeout: 60_000 })
}

test('Left from the Crunchylists tab content goes back to Watchlist, not the side menu', async ({ page }) => {
  await open(page)
  await page.keyboard.press('ArrowRight')
  await expect(page.locator('#tab-lists')).toBeFocused()
  await expect(page.locator('#tab-lists svg')).toHaveCount(1) // its own icon
  await page.keyboard.press('Enter')
  await expect(page.locator('#list-0')).toBeFocused()

  await page.keyboard.press('ArrowLeft') // the left edge of the Crunchylists content
  await expect(page).toHaveURL(/\/watchlist$/)
  await expect(page.locator('#tab-watchlist')).toBeFocused()
  await expect(page.locator('#nav-home')).toHaveCount(0)

  await page.keyboard.press('ArrowLeft') // on Watchlist, the left edge still opens the menu
  await expect(page.locator('#nav-home')).toBeVisible()
})
