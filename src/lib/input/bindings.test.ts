import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DOUBLE_TAP_MS,
  armBindingCapture,
  armButtonCapture,
  bindingLabel,
  buttonName,
  feedCapture,
  feedCaptureEdge,
  getNextEpisodeBinding,
  getNextEpisodeBtn,
  getPrevEpisodeBinding,
  getPrevEpisodeBtn,
  getSkipBackBinding,
  getSkipBackBtn,
  getSkipForwardBinding,
  getSkipForwardBtn,
  parseBinding,
  resolveButton,
  resolveChord,
  resolveDouble,
  serializeBinding,
  setNextEpisodeBinding,
  setNextEpisodeBtn,
  setPrevEpisodeBinding,
  setPrevEpisodeBtn,
  setSkipBackBinding,
  setSkipBackBtn,
  setSkipForwardBinding,
  tickCapture,
  type ControlBinding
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

  it('parses, normalizes, formats, and resolves double-press and 2-button chord combinations', () => {
    expect(parseBinding('7')).toEqual({ kind: 'single', button: 7 })
    expect(parseBinding('5x2')).toEqual({ kind: 'double', button: 5 })
    expect(parseBinding('5+4')).toEqual({ kind: 'chord', buttons: [4, 5] })
    expect(parseBinding('4+4')).toBeNull()
    expect(parseBinding('0+5')).toBeNull() // A (0) is a nav button, not bindable
    expect(parseBinding('0x2')).toBeNull()

    expect(bindingLabel({ kind: 'single', button: 7 })).toBe('R2')
    expect(bindingLabel({ kind: 'double', button: 5 })).toBe('R1 ×2')
    expect(bindingLabel({ kind: 'chord', buttons: [4, 5] })).toBe('L1 + R1')
    expect(bindingLabel(null)).toBe('None')

    // Coexisting combinations on overlapping buttons do not conflict:
    // R1 = skip forward, L1 + R1 = next episode, L1 ×2 = previous episode
    setSkipForwardBinding({ kind: 'single', button: 5 })
    setNextEpisodeBinding({ kind: 'chord', buttons: [5, 4] }) // reversed order normalizes to [4, 5]
    setPrevEpisodeBinding({ kind: 'double', button: 4 })

    expect(getSkipForwardBinding()).toEqual({ kind: 'single', button: 5 })
    expect(getNextEpisodeBinding()).toEqual({ kind: 'chord', buttons: [4, 5] })
    expect(getPrevEpisodeBinding()).toEqual({ kind: 'double', button: 4 })
    expect(serializeBinding(getNextEpisodeBinding()!)).toBe('4+5')
    expect(resolveButton(5)).toBe('next')
    expect(resolveChord(5, 4)).toBe('nextEpisode')
    expect(resolveDouble(4)).toBe('prevEpisode')

    // Identical chord on prevEpisode clears nextEpisode; binding skipBack onto skipForward swaps them
    setPrevEpisodeBinding({ kind: 'chord', buttons: [4, 5] })
    expect(getNextEpisodeBinding()).toBeNull()
    expect(getPrevEpisodeBinding()).toEqual({ kind: 'chord', buttons: [4, 5] })

    setSkipBackBinding({ kind: 'single', button: 5 })
    expect(getSkipBackBinding()).toEqual({ kind: 'single', button: 5 })
    expect(getSkipForwardBinding()).toEqual({ kind: 'single', button: 6 }) // swapped with previous skipBack
  })

  it('captures single button, double-tap, 2-button chord, clear, and cancel gestures', () => {
    // 1. Chord: hold L1 (4) + press R1 (5)
    let captured: ControlBinding | null | undefined
    armBindingCapture((b) => (captured = b))
    expect(feedCaptureEdge(4, true, 100)).toBe(true)
    expect(captured).toBeUndefined()
    expect(feedCaptureEdge(5, true, 140)).toBe(true)
    expect(captured).toEqual({ kind: 'chord', buttons: [4, 5] })

    // 2. Double-tap: tap R1 (5) twice within DOUBLE_TAP_MS
    captured = undefined
    armBindingCapture((b) => (captured = b))
    feedCaptureEdge(5, true, 100)
    feedCaptureEdge(5, false, 150)
    expect(captured).toBeUndefined()
    feedCaptureEdge(5, true, 260)
    expect(captured).toEqual({ kind: 'double', button: 5 })

    // 3. Single button: tap L1 (4), release, let double-tap window expire
    captured = undefined
    armBindingCapture((b) => (captured = b))
    feedCaptureEdge(4, true, 100)
    feedCaptureEdge(4, false, 150)
    tickCapture(150 + DOUBLE_TAP_MS - 1)
    expect(captured).toBeUndefined()
    tickCapture(150 + DOUBLE_TAP_MS)
    expect(captured).toEqual({ kind: 'single', button: 4 })

    // 4. B cancels when allowClear is false
    const onCancel = vi.fn()
    captured = undefined
    armBindingCapture((b) => (captured = b), { allowClear: false, onCancel })
    expect(feedCaptureEdge(1, true, 100)).toBe(true)
    expect(onCancel).toHaveBeenCalledTimes(1)
    expect(captured).toBeUndefined()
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
