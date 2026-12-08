import { beforeEach, describe, expect, it } from 'vitest'
import {
  armButtonCapture,
  buttonName,
  feedCapture,
  getNextEpisodeBtn,
  getPrevEpisodeBtn,
  getSkipBackBtn,
  getSkipForwardBtn,
  resolveButton,
  setNextEpisodeBtn,
  setPrevEpisodeBtn,
  setSkipBackBtn
} from './bindings'

describe('controls button bindings', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  it('defaults next/previous episode bindings to null (None) while keeping L2/R2 skip defaults', () => {
    expect(getSkipBackBtn()).toBe(6)
    expect(getSkipForwardBtn()).toBe(7)
    expect(getPrevEpisodeBtn()).toBeNull()
    expect(getNextEpisodeBtn()).toBeNull()
    expect(buttonName(null)).toBe('None')
    expect(resolveButton(4)).toBeNull()
    expect(resolveButton(5)).toBeNull()
  })

  it('binds and resolves next/previous episode buttons and prevents duplicate assignments', () => {
    setPrevEpisodeBtn(4) // L1
    setNextEpisodeBtn(5) // R1
    expect(resolveButton(4)).toBe('prevEpisode')
    expect(resolveButton(5)).toBe('nextEpisode')

    // Binding nextEpisode to L1 clears prevEpisode cleanly
    setNextEpisodeBtn(4)
    expect(getNextEpisodeBtn()).toBe(4)
    expect(getPrevEpisodeBtn()).toBeNull()

    // Rebinding skipBack onto L1 clears any conflicting episode bind
    setSkipBackBtn(4)
    expect(getSkipBackBtn()).toBe(4)
    expect(getNextEpisodeBtn()).toBeNull()
  })

  it('allows clearing an optional episode bind by pressing B (1) during capture', () => {
    let captured: number | null | undefined = undefined
    armButtonCapture((idx) => {
      captured = idx
    }, true)
    expect(feedCapture(1)).toBe(true)
    expect(captured).toBeNull()
  })
})
