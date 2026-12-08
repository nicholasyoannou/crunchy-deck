import { test, expect } from '@playwright/test'

// Settings, driven with the keyboard as the D-pad is. `window.cr` is a stand-in that answers "not ok" to
// everything but sign-in, which is all the category list and About need.

test('a category opens at its top even when the list was scrolled down to reach it', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 420 }) // short enough that About sits below the fold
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
        update: new Proxy({}, { get: () => () => undefined })
      },
      { get: (t, k) => (k in t ? (t as any)[k] : fallback({})) }
    )
  })
  await page.goto('/settings')
  await expect(page.locator('#set-cat-account')).toBeFocused({ timeout: 60_000 })
  await page.locator('#set-cat-about').focus() // scrolls the list down to it
  const scroller = page.locator('#settings-body').locator('xpath=..')
  expect(await scroller.evaluate((e) => e.scrollTop)).toBeGreaterThan(0)

  await page.keyboard.press('Enter')
  await expect(page.locator('#about-contrib-nicholasyoannou')).toBeFocused()
  await expect.poll(() => scroller.evaluate((e) => e.scrollTop)).toBe(0)
})
