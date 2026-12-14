import { test, expect, type Page } from '@playwright/test'

// Who's watching? / Create Profile / Choose an avatar, driven with the keyboard as the D-pad is.
// `window.cr` is a stand-in for the main process: an account with one profile and room for five.

async function open(page: Page, path: string, lapsed = false) {
  await page.addInitScript((lapsed) => {
    const w = window as any
    Math.random = () => 0 // the "random" starting avatar and background are the first ones
    const calls: string[] = []
    const profiles: any[] = [{ profile_id: 'p1', profile_name: 'Main', avatar: 'x.png', is_selected: true }]
    // Premium on hold: CR keeps the extra profile but marks it can_switch:false and drops tier_max_profiles to 1.
    if (lapsed) profiles.push({ profile_id: 'p9', profile_name: 'Teen', avatar: 'y.png', is_pin_protected: true, can_switch: false })
    const ok = <T,>(data: T) => Promise.resolve({ ok: true, data })
    const no = async () => ({ ok: false, error: 'a stand-in' })
    const auth = {
      status: () => ok({ authenticated: true }), // or Home bounces to /login
      profiles: () => ok({ profiles: profiles.slice(), maxProfiles: 5, tierMaxProfiles: lapsed ? 1 : 5 }),
      switchProfile: (id: string) => (calls.push(`switch:${id}`), ok({ profile_id: id })),
      avatars: () => ok([{ title: 'A Made-Up Show', avatars: ['a1.png', 'a2.png', 'a3.png'] }]),
      wallpapers: () => ok([{ title: 'A Made-Up Show', wallpapers: ['w1.png', 'w2.png'] }]),
      createProfile: (name: string, avatar: string, wallpaper?: string, teen?: boolean) => {
        calls.push(`create:${name}:${avatar}:${wallpaper}:${teen ? 'teen' : 'standard'}`)
        const p = { profile_id: 'p2', profile_name: name, avatar }
        profiles.push(p)
        return ok(p)
      }
    }
    const fallback = (t: any) => new Proxy(t, { get: (o, k) => (k in o ? o[k] : no) })
    const rest = (_t: unknown, key: string) =>
      key === 'update' ? new Proxy({}, { get: () => () => undefined }) : fallback({})
    const account = { onHold: () => ok(lapsed) }
    w.cr = new Proxy(
      { log: () => {}, version: '0.0.0', steam: false, onWindowFocus: () => () => {}, auth: fallback(auth), account: fallback(account) },
      { get: (t, k) => (k in t ? t[k as keyof typeof t] : rest(t, String(k))) }
    )
    w.__calls = calls
  }, lapsed)
  await page.goto(path)
}
const calls = (page: Page) => page.evaluate(() => (window as any).__calls as string[])

test('with one profile, sign-in goes straight home', async ({ page }) => {
  await open(page, '/profiles')
  await expect(page).toHaveURL(/\/home$/, { timeout: 60_000 })
  expect(await calls(page)).toEqual(['switch:p1'])
})

test('Switch profile shows the picker even with one profile, and a profile can be added', async ({ page }) => {
  await open(page, '/profiles?pick=1')
  await expect(page.locator('#profile-0')).toBeFocused({ timeout: 60_000 })
  expect(await calls(page)).toEqual([])

  await page.keyboard.press('ArrowRight')
  await expect(page.locator('#profile-add')).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page.locator('#new-create')).toBeFocused()
  await expect(page.locator('#new-name')).toHaveValue('Profile 2')

  // Change avatar → the picker lands on the current one; choosing returns to the form with it set.
  await page.locator('#new-avatar').focus()
  await page.keyboard.press('Enter')
  await expect(page.locator('#avatar-0-0')).toBeFocused()
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('Enter')
  await expect(page.locator('#new-create')).toBeFocused()
  await expect(page.locator('img[alt="Chosen avatar"]')).toHaveAttribute('src', /a2\.png$/)

  await page.keyboard.press('Enter')
  await expect(page.locator('#profile-1')).toBeFocused()
  await expect(page.locator('#profile-1')).toContainText('Profile 2')
  expect(await calls(page)).toEqual(['create:Profile 2:a2.png:w1.png:standard']) // a background, like CR's apps
})

test('B on Create Profile goes back to the picker without creating anything', async ({ page }) => {
  await open(page, '/profiles?pick=1')
  await expect(page.locator('#profile-0')).toBeFocused({ timeout: 60_000 })
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('Enter')
  await expect(page.locator('#new-create')).toBeFocused()
  await page.keyboard.press('Backspace')
  await expect(page.locator('#profile-0')).toBeFocused()
  expect(await calls(page)).toEqual([])
})

test('a new profile can be a teen profile, and "?" shows the content ratings guide as a QR code in the side panel', async ({ page }) => {
  await open(page, '/profiles?pick=1')
  await expect(page.locator('#profile-0')).toBeFocused({ timeout: 60_000 })
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('Enter')
  await expect(page.locator('#new-create')).toBeFocused()
  await expect(page.locator('img[alt="Chosen background"]')).toHaveAttribute('src', /w1\.png$/)

  await expect(page.locator('#new-teen')).toHaveAttribute('aria-checked', 'false')
  await page.locator('#new-teen').focus()
  await page.keyboard.press('Enter')
  await expect(page.locator('#new-teen')).toHaveAttribute('aria-checked', 'true')

  await page.locator('#new-teen-help').focus()
  await page.keyboard.press('Enter') // the side panel, as Options opens it
  await expect(page.locator('#opt-info-close')).toBeFocused()
  await expect(page.locator('#ep-options-panel img[alt^="QR code"]')).toHaveAttribute('src', /^data:image\/png/)
  await page.keyboard.press('Backspace') // B closes the panel, back on "?" in the form
  await expect(page.locator('#ep-options-panel')).toHaveCount(0)
  await expect(page.locator('#new-teen-help')).toBeFocused()
  await expect(page.locator('#new-teen')).toHaveAttribute('aria-checked', 'true')

  await page.locator('#new-create').focus()
  await page.keyboard.press('Enter')
  await expect(page.locator('#profile-1')).toBeFocused()
  expect(await calls(page)).toEqual(['create:Profile 2:a1.png:w1.png:teen'])
})

test('with premium on hold, a profile CR blocks shows why in the side panel instead of asking for its PIN', async ({ page }) => {
  await open(page, '/profiles?pick=1', true)
  await expect(page.locator('#profile-0')).toBeFocused({ timeout: 60_000 })
  await expect(page.locator('#profile-1 [aria-label="Needs Premium"]')).toBeVisible() // the crown, not the PIN badge
  await expect(page.locator('#profile-1 [aria-label="PIN protected"]')).toHaveCount(0)

  await page.keyboard.press('ArrowRight')
  await expect(page.locator('#profile-1')).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page.getByText('Your subscription is on hold')).toBeVisible()
  await expect(page.getByText(/To continue using all your profiles, log in with your main profile/)).toBeVisible()
  await expect(page.locator('#pin-key-1')).toHaveCount(0) // no PIN pad
  expect(await calls(page)).toEqual([]) // and no switch attempt
})
