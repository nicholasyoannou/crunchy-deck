import { test, expect, type Page } from '@playwright/test'

// The Downloads page and the Widevine module's licence dialog, driven with the keyboard exactly as
// the D-pad is: the layout maps the arrow keys to the same commands. No Electron takes part —
// `window.cr` is a stand-in that answers like the main process, and records what it was asked.

type Item = {
  id: string
  episodeId: string
  title: string
  seriesTitle: string
  seasonNumber: number | null
  episodeNumber: number | null
  state: string
  received: number
  total: number | null
  bytesPerSecond: number | null
  height: number | null
  file: string | null
  error: string | null
  authExpired: boolean
  addedAt: number
}

async function openDownloads(page: Page, opts: { missingFfmpeg?: boolean } = {}) {
  await page.addInitScript((opts: { missingFfmpeg?: boolean }) => {
    const w = window as any
    const calls: string[] = []
    let listener: ((change: unknown) => void) | null = null
    const state = {
      used: false,
      canInstallFfmpeg: true,
      tool: {
        engines: ['module'],
        module: { supported: true, browserCopy: '4.10.2710.0', installed: null, consented: false },
        ffmpeg: opts.missingFfmpeg ? null : 'ffmpeg version 7.1'
      },
      settings: { dir: 'C:/Users/me/Downloads/Crunchy Deck', maxHeight: 1080 },
      consent: null as {
        version: string
        browserCopy: string | null
        needsWidevine?: boolean
        needsFfmpeg?: boolean
        ffmpegSizeMb?: number | null
      } | null,
      items: [] as Item[]
    }
    const emit = () =>
      listener?.({
        available: true,
        used: state.used,
        canInstallFfmpeg: state.canInstallFfmpeg,
        tool: state.tool,
        items: state.items,
        consent: state.consent,
        settings: state.settings
      })
    const ok = <T,>(data: T) => Promise.resolve({ ok: true, data })
    const item = (over: Partial<Item>): Item => ({
      id: 'd1',
      episodeId: 'ep-1',
      title: 'A Made-Up Episode',
      seriesTitle: 'A Made-Up Show',
      seasonNumber: 1,
      episodeNumber: 2,
      state: 'downloading',
      received: 0,
      total: 4194304,
      bytesPerSecond: 1048576,
      height: 720,
      file: null,
      error: null,
      authExpired: false,
      addedAt: Date.now(),
      ...over
    })
    const downloads = {
      snapshot: () => ok({ available: true, ...state }),
      setup: async () => {
        calls.push('setup')
        const needsFfmpeg = !state.tool.ffmpeg
        state.consent = {
          version: '4.10.2710.0',
          browserCopy: '4.10.2710.0',
          needsWidevine: true,
          needsFfmpeg,
          ffmpegSizeMb: needsFfmpeg ? 62 : null
        }
        emit()
        return ok(undefined)
      },
      acceptModule: async () => {
        calls.push('accept')
        state.consent = null
        state.tool = {
          ...state.tool,
          ffmpeg: state.tool.ffmpeg ?? 'ffmpeg version N-btbn',
          module: { ...state.tool.module, consented: true, installed: '4.10.2710.0' }
        }
        emit()
        return ok(undefined)
      },
      declineModule: async () => {
        calls.push('decline')
        state.consent = null
        emit()
        return ok(undefined)
      },
      onChange: (cb: (change: unknown) => void) => (listener = cb)
    }
    // Everything else the layout touches (the updater, the profile's preferences) answers "not ok".
    const rest = (_t: unknown, key: string) =>
      key === 'update' ? new Proxy({}, { get: () => () => undefined }) : async () => ({ ok: false, error: 'a stand-in' })
    w.cr = new Proxy({ log: () => {}, version: '0.0.0', steam: false, onWindowFocus: () => () => {}, downloads }, { get: (t, k) => (k in t ? t[k as keyof typeof t] : rest(t, String(k))) })
    w.__fake = {
      calls,
      start: () => {
        state.used = true
        state.items = [item({ state: 'queued' })]
        emit()
      },
      progress: () => {
        state.used = true
        state.items = [item({ state: 'downloading', received: 1048576 })]
        emit()
      },
      finish: () => {
        state.used = true
        state.items = [item({ state: 'done', received: 4194304, file: 'C:/Users/me/Downloads/Crunchy Deck/.crunchy-cache/d1.cdv' })]
        emit()
      },
      finishTwo: () => {
        state.used = true
        const done = { state: 'done', received: 4194304 }
        state.items = [
          item({ ...done, id: 'd1', file: 'C:/x/d1.cdv' }),
          item({ ...done, id: 'd2', episodeId: 'ep-2', episodeNumber: 3, title: 'Another Made-Up Episode', file: 'C:/x/d2.cdv' })
        ]
        emit()
      },
      fail: () => {
        state.items = [item({ state: 'failed', error: 'Downloads need ffmpeg, and none was found.' })]
        emit()
      }
    }
  }, opts)
  await page.goto('/downloads')
  // As long a wait as a cold dev server needs: it compiles the route and re-optimizes its
  // dependencies on the way, and reloads the page once, which this wait survives.
  await expect(page.locator('#dl-setup')).toBeFocused({ timeout: 60_000 })
}

test('the module consent dialog links Google terms cleanly and accepts only on purpose', async ({ page }) => {
  await openDownloads(page)
  await expect(page.getByText('Not found: video needs it')).toHaveCount(0) // the stand-in says ffmpeg is there

  await page.keyboard.press('Enter') // "Set up…"
  await expect(page.locator('#consent-decline')).toBeFocused()
  expect(await page.evaluate(() => (window as any).__fake.calls)).toEqual(['setup'])
  expect(await page.evaluate(() => document.getElementById('app-content')!.inert)).toBe(true) // the page beneath is out of reach

  // Concise hyperlinked terms instead of a raw licence wall.
  await expect(page.getByText('Terms of Service')).toBeVisible()
  await expect(page.getByText('Widevine CDM License Terms')).toBeVisible()
  await expect(page.locator('#consent-text')).toHaveCount(0)

  // Left inside the consent modal must not open NavMenu behind it.
  await page.keyboard.press('ArrowLeft')
  await expect(page.locator('#nav-downloads')).toHaveCount(0)
  await expect(page.locator('#consent-decline')).toBeFocused()

  await page.keyboard.press('ArrowRight')
  await expect(page.locator('#consent-accept')).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page.locator('#consent-accept')).toHaveCount(0)
  expect(await page.evaluate(() => (window as any).__fake.calls)).toEqual(['setup', 'accept'])
  await expect(page.locator('#dl-setup')).toHaveCount(0)
})

test('Back on the licence answers no, and nothing is accepted', async ({ page }) => {
  await openDownloads(page)
  await page.keyboard.press('Enter') // "Set up…"
  await expect(page.locator('#consent-decline')).toBeFocused()
  await page.keyboard.press('Backspace')
  await expect(page.locator('#consent-decline')).toHaveCount(0)
  expect(await page.evaluate(() => (window as any).__fake.calls)).toEqual(['setup', 'decline'])
  expect(await page.evaluate(() => document.getElementById('app-content')!.inert)).toBe(false)
})

test('a download in progress updates the Downloads page without stealing focus, and a finished episode shows as its own card', async ({ page }) => {
  await openDownloads(page)
  await page.evaluate(() => (window as any).__fake.start())
  await expect(page.locator('text=In line')).toBeVisible()
  await page.evaluate(() => (window as any).__fake.progress())
  await expect(page.getByText(/Downloading… · 1\.0 MB/)).toBeVisible()
  await expect(page.locator('#dl-setup')).toBeFocused()
  await page.evaluate(() => (window as any).__fake.finish())
  await expect(page.locator('#dl-ep-0')).toContainText('A Made-Up Show · S1 E2')
  await expect(page.locator('#dl-ep-0')).toContainText('720p · 4.2 MB')
  await page.locator('#dl-ep-0').focus()
  await page.keyboard.press('Enter') // a lone episode plays straight away
  await expect(page).toHaveURL(/\/watch\/offline\/d1$/)
})

test('several episodes of a series stack into one card that opens them, and they play from the device', async ({ page }) => {
  await openDownloads(page)
  await page.evaluate(() => (window as any).__fake.finishTwo())
  await expect(page.locator('#dl-series-0')).toContainText('2 episodes')
  await expect(page.locator('#dl-ep-0, #dl-ep-1')).toHaveCount(0)
  await page.locator('#dl-series-0').focus()
  await page.keyboard.press('Enter')
  await expect(page).toHaveURL(/\/series\/A%20Made-Up%20Show\?downloaded=1$/)
  await expect(page.getByRole('heading', { name: 'A Made-Up Show' })).toBeVisible()
  await expect(page.locator('#ep-0')).toContainText('A Made-Up Episode')
  await expect(page.locator('#ep-1')).toContainText('Another Made-Up Episode')
  await expect(page.locator('#ep-2')).toHaveCount(0)
  await expect(page.locator('#hero-watchlist')).toHaveCount(0) // online-only actions stay out of the way
  await expect(page.locator('#hero-more')).toHaveCount(0)
  await expect(page.locator('#hero-play')).toBeFocused()
  await expect(page.locator('#hero-play')).toHaveText(/^\W*Play$/) // nothing started yet
  await page.keyboard.press('Enter')
  await expect(page).toHaveURL(/\/watch\/offline\/d1$/)
})

test('a failed download says what to do about it', async ({ page }) => {
  await openDownloads(page)
  await page.evaluate(() => (window as any).__fake.fail())
  await expect(page.locator('#app-content').getByText('Downloads need ffmpeg, and none was found.')).toBeVisible()
  await expect(page.locator('#dl-retry-0')).toBeVisible()
})

test('Downloads stays hidden in the menu until a download is triggered', async ({ page }) => {
  await openDownloads(page)
  // Left opens the menu, but Downloads is not listed before first use.
  for (let press = 0; press < 8 && !(await page.locator('#nav-home').count()); press++) {
    await page.keyboard.press('ArrowLeft')
    await page.waitForTimeout(200)
  }
  await expect(page.locator('#nav-home')).toBeVisible()
  await expect(page.locator('#nav-downloads')).toHaveCount(0)

  // Once a download is triggered, Downloads appears in the menu as the active destination.
  await page.evaluate(() => (window as any).__fake.start())
  await expect(page.locator('#nav-downloads')).toBeVisible()
  await expect(page.locator('#nav-downloads')).toHaveAttribute('aria-current', 'page')
})

test('when system ffmpeg is missing, setup tells the user it will also download a private copy of FFmpeg', async ({ page }) => {
  await openDownloads(page, { missingFfmpeg: true })
  await expect(page.getByText('ffmpeg wasn\'t found: video downloads need it.')).toHaveCount(0)
  await expect(page.getByText(/private copy of FFmpeg/i)).toBeVisible()

  await page.keyboard.press('Enter') // "Set up…"
  await expect(page.locator('#consent-decline')).toBeFocused()
  await expect(page.getByText(/private copy of FFmpeg \(~62 MB\)/)).toBeVisible()
  await expect(page.getByText(/nothing is installed system-wide/i)).toBeVisible()
  await expect(page.getByText('GNU GPL v3')).toBeVisible()

  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('Enter')
  await expect(page.locator('#consent-accept')).toHaveCount(0)
  await expect(page.locator('#dl-setup')).toHaveCount(0)
})
