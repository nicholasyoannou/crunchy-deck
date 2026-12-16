import { beforeEach, describe, expect, it } from 'vitest'
import {
  clearPageStates,
  isBackNavigation,
  markNavigation,
  pageKey,
  readBackPageState,
  savePageState
} from './pageState'

describe('pageState', () => {
  beforeEach(() => {
    clearPageStates()
  })

  it('restores saved state on popstate (Back) and drops it on fresh forward navigation', () => {
    const key = pageKey(new URL('http://app/browse?categories=action'))
    savePageState(key, { scrollTop: 640, focusedId: 'browse-14', data: { sort: 'newly_added' } })

    markNavigation('popstate')
    expect(isBackNavigation()).toBe(true)
    expect(readBackPageState<{ sort: string }>(key)).toEqual({
      scrollTop: 640,
      focusedId: 'browse-14',
      data: { sort: 'newly_added' }
    })

    markNavigation('goto')
    expect(isBackNavigation()).toBe(false)
    expect(readBackPageState(key)).toBeNull()

    // Forward navigation cleared stale state for that URL.
    markNavigation('popstate')
    expect(readBackPageState(key)).toBeNull()
  })

  it('clears all saved states when clearPageStates is called', () => {
    savePageState('/history', { scrollTop: 320, focusedId: 'hist-5' })
    markNavigation('popstate')
    clearPageStates()
    expect(isBackNavigation()).toBe(false)
    markNavigation('popstate')
    expect(readBackPageState('/history')).toBeNull()
  })
})
