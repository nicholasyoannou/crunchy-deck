import { afterEach, describe, expect, it, vi } from 'vitest'
import { endSkim, isSkimHeld, skimMultiplier, startSkim } from './skim'

afterEach(() => endSkim())

describe('trigger skimming', () => {
  it('steps at the normal interval until a hold passes 1.5s, then doubles up to 8x', () => {
    expect(skimMultiplier(0)).toBe(1)
    startSkim(1000)
    expect(skimMultiplier(1000)).toBe(1)
    expect(skimMultiplier(2499)).toBe(1)
    expect(skimMultiplier(2500)).toBe(2)
    expect(skimMultiplier(4000)).toBe(4)
    expect(skimMultiplier(5500)).toBe(8)
    expect(skimMultiplier(60_000)).toBe(8)
  })

  it('announces the end of a hold once and drops back to the normal step', () => {
    const ended = vi.fn()
    window.addEventListener('cr:skim-end', ended)
    startSkim(0)
    expect(isSkimHeld()).toBe(true)
    endSkim()
    endSkim()
    window.removeEventListener('cr:skim-end', ended)
    expect(ended).toHaveBeenCalledTimes(1)
    expect(isSkimHeld()).toBe(false)
    expect(skimMultiplier(10_000)).toBe(1)
  })
})
