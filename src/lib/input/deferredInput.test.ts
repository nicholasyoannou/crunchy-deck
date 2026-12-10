import { beforeEach, describe, expect, it } from 'vitest'
import {
  autoFocus,
  beginDeferredInput,
  endDeferredInput,
  focusMovedWhileLoading,
  noteCommand,
  noteFocusMoved,
  takeDeferredInput
} from './deferredInput'

describe('deferred input while a page is loading', () => {
  beforeEach(() => endDeferredInput())

  it('keeps D-pad and L1/R1 presses made while nothing is focusable', () => {
    beginDeferredInput()
    noteCommand('down', 0)
    noteCommand('next', 0)
    expect(takeDeferredInput()).toEqual([
      { kind: 'move', dir: 'down' },
      { kind: 'season', step: 1 }
    ])
  })

  it('ignores presses once the page has focusable elements, and records nothing when no page is loading', () => {
    beginDeferredInput()
    noteCommand('down', 3)
    expect(takeDeferredInput()).toEqual([])
    endDeferredInput()
    noteCommand('down', 0)
    beginDeferredInput()
    expect(takeDeferredInput()).toEqual([])
  })

  it('drops kept presses on Back, confirm, menu or search', () => {
    beginDeferredInput()
    noteCommand('down', 0)
    noteCommand('cancel', 0)
    expect(takeDeferredInput()).toEqual([])
  })

  it('tells a user focus move from the app focusing something itself', () => {
    document.body.innerHTML = '<div id="app-content"><button id="a" data-focusable></button></div><button id="nav" data-focusable></button>'
    const a = document.getElementById('a')!
    const nav = document.getElementById('nav')!
    beginDeferredInput()
    window.addEventListener('focusin', noteFocusMoved)
    autoFocus(() => a.focus())
    expect(focusMovedWhileLoading()).toBe(false)
    nav.focus() // outside the page (side menu)
    expect(focusMovedWhileLoading()).toBe(false)
    a.focus()
    expect(focusMovedWhileLoading()).toBe(true)
    window.removeEventListener('focusin', noteFocusMoved)
  })
})
