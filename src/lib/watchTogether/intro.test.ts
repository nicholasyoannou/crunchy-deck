import { beforeEach, describe, expect, it } from 'vitest'
import { get } from 'svelte/store'
import { downloads } from '$lib/downloads/store'
import { INTRO_PAGES, closeWtIntro, openWtIntroIfNew, stepWtIntro, wtIntro, wtIntroPages } from './intro'

describe('Watch Together explainer', () => {
  beforeEach(() => {
    localStorage.clear()
    wtIntro.set({ open: false, step: 0 })
    downloads.update((d) => ({ ...d, available: true }))
  })

  it('shows on the first visit and steps forward and back within its pages', () => {
    openWtIntroIfNew()
    expect(get(wtIntro)).toEqual({ open: true, step: 0 })
    stepWtIntro(-1)
    expect(get(wtIntro).step).toBe(0)
    for (let i = 1; i < INTRO_PAGES.length; i++) stepWtIntro(1)
    expect(get(wtIntro).step).toBe(INTRO_PAGES.length - 1)
    expect(get(wtIntro).open).toBe(true)
  })

  it('finishing or skipping marks it seen, so it never shows again', () => {
    openWtIntroIfNew()
    for (let i = 0; i < INTRO_PAGES.length; i++) stepWtIntro(1)
    expect(get(wtIntro).open).toBe(false)
    openWtIntroIfNew()
    expect(get(wtIntro).open).toBe(false)

    localStorage.clear()
    openWtIntroIfNew()
    closeWtIntro()
    openWtIntroIfNew()
    expect(get(wtIntro).open).toBe(false)
  })

  it('omits the Stream over Wi-Fi setup step when the cache helper is not bundled', () => {
    downloads.update((d) => ({ ...d, available: false }))
    const pages = get(wtIntroPages)
    expect(pages.some((p) => p.scene === 'setup')).toBe(false)
    expect(pages.length).toBe(INTRO_PAGES.length - 1)

    openWtIntroIfNew()
    for (let i = 1; i < pages.length; i++) stepWtIntro(1)
    expect(get(wtIntro).step).toBe(pages.length - 1)
    expect(pages[get(wtIntro).step].scene).toBe('done')
    stepWtIntro(1)
    expect(get(wtIntro).open).toBe(false)
  })
})
