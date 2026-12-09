import { describe, expect, it } from 'vitest'
import { shouldConfirmExitOnBack } from './commands'

describe('shouldConfirmExitOnBack', () => {
  it('opens exit confirm on top-level entry routes', () => {
    expect(shouldConfirmExitOnBack('/')).toBe(true)
    expect(shouldConfirmExitOnBack('/home')).toBe(true)
    expect(shouldConfirmExitOnBack('/login')).toBe(true)
    expect(shouldConfirmExitOnBack('/profiles', '')).toBe(true)
  })

  it('uses history.back() for in-app profile switching and profile sub-views', () => {
    expect(shouldConfirmExitOnBack('/profiles', '?pick=1')).toBe(false)
    expect(shouldConfirmExitOnBack('/profiles', '?new=1')).toBe(false)
    expect(shouldConfirmExitOnBack('/profiles', '?edit=p1')).toBe(false)
    expect(shouldConfirmExitOnBack('/profiles', '?pin=p1')).toBe(false)
    expect(shouldConfirmExitOnBack('/settings', '')).toBe(false)
    expect(shouldConfirmExitOnBack('/series/G123', '')).toBe(false)
  })
})
