import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { startGamepadPoller } from './poller'
import { dispatchCommand } from './commands'
import { isSkimHeld } from './skim'
import {
  armBindingCapture,
  cancelButtonCapture,
  setNextEpisodeBinding,
  setPrevEpisodeBinding,
  setSkipForwardBinding,
  type ControlBinding
} from './bindings'

vi.mock('./commands', () => ({ dispatchCommand: vi.fn() }))

function pad(index: number, id = `controller-${index}`): Gamepad {
  const buttons = Array.from({ length: 17 }, () => ({ pressed: false, touched: false, value: 0 }))
  return { index, id, connected: true, axes: [0, 0], buttons } as unknown as Gamepad
}

function press(p: Gamepad, button: number, pressed: boolean) {
  Object.assign(p.buttons[button], { pressed, value: Number(pressed) })
}

function stickX(p: Gamepad, x: number) {
  (p.axes as number[])[0] = x
}

const calls = () => vi.mocked(dispatchCommand).mock.calls.length

let frame: FrameRequestCallback
let pads: (Gamepad | null)[]
let stop: () => void
let time: number

// Advance n animation frames of 16ms each (60 frames ≈ a one-second hold).
function tick(n = 1) {
  for (let i = 0; i < n; i++) {
    time += 16
    frame(time)
  }
}

beforeEach(() => {
  time = 0
  pads = [pad(0), pad(1)]
  vi.spyOn(performance, 'now').mockImplementation(() => time)
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    frame = cb
    return 1
  })
  vi.stubGlobal('cancelAnimationFrame', vi.fn())
  Object.defineProperty(navigator, 'getGamepads', { configurable: true, value: () => pads })
  vi.mocked(dispatchCommand).mockClear()
  stop = startGamepadPoller()
})

afterEach(() => {
  stop()
  cancelButtonCapture()
  localStorage.clear()
  history.replaceState({}, '', '/')
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('per-controller input state', () => {
  for (const index of [0, 1]) {
    it(`fires one command per press from slot ${index} with an idle peer`, () => {
      const p = pads[index]!
      press(p, 0, true) // hold A
      tick(60)
      expect(dispatchCommand).toHaveBeenCalledTimes(1)
      press(p, 0, false)
      tick()
      press(p, 0, true)
      tick(60)
      expect(dispatchCommand).toHaveBeenCalledTimes(2)
    })
  }
  it('preserves independent edges when both controllers press the same button', () => {
    press(pads[0]!, 0, true)
    tick()
    press(pads[1]!, 0, true)
    tick(10)
    expect(dispatchCommand).toHaveBeenCalledTimes(2)
  })
  it('does not restart stick presses or lose repeat to an idle peer', () => {
    stickX(pads[0]!, 0.8)
    tick(10) // still inside the repeat's initial delay
    expect(dispatchCommand).toHaveBeenCalledTimes(1)
    tick(20)
    expect(calls()).toBeGreaterThan(1)
    stickX(pads[0]!, 0)
    tick()
    const count = calls()
    tick(60)
    expect(dispatchCommand).toHaveBeenCalledTimes(count)
  })
  it('clears state when a controller disconnects and its slot is reused', () => {
    press(pads[0]!, 0, true)
    tick()
    pads[0] = null
    tick()
    pads[0] = pad(0)
    press(pads[0], 0, true)
    tick(10)
    expect(dispatchCommand).toHaveBeenCalledTimes(2)
  })
  it('clears state when a different device replaces a slot between frames', () => {
    press(pads[0]!, 0, true)
    tick()
    pads[0] = pad(0, 'replacement')
    press(pads[0], 0, true)
    tick()
    expect(dispatchCommand).toHaveBeenCalledTimes(2)
  })
  it('retains single-controller behavior with sparse gamepad slots', () => {
    pads = [null, pad(1)]
    press(pads[1]!, 0, true)
    tick(60)
    expect(dispatchCommand).toHaveBeenCalledTimes(1)
  })
  it('keeps skip hold repeat independent of an idle controller and stops on release', () => {
    history.replaceState({}, '', '/watch/test') // skip-hold only repeats in the player
    press(pads[0]!, 7, true) // R2 = default skip forward
    tick(10)
    expect(dispatchCommand).toHaveBeenCalledTimes(1)
    expect(dispatchCommand).toHaveBeenCalledWith('next')
    tick(30)
    expect(calls()).toBeGreaterThan(1)
    press(pads[0]!, 7, false)
    tick()
    const count = calls()
    tick(60)
    expect(dispatchCommand).toHaveBeenCalledTimes(count)
  })
  it('marks a held skip trigger in the player as a skim and ends it on release', () => {
    history.replaceState({}, '', '/watch/test')
    const ended = vi.fn()
    window.addEventListener('cr:skim-end', ended)
    press(pads[0]!, 7, true)
    tick()
    expect(isSkimHeld()).toBe(true)
    press(pads[0]!, 7, false)
    tick()
    window.removeEventListener('cr:skim-end', ended)
    expect(isSkimHeld()).toBe(false)
    expect(ended).toHaveBeenCalledTimes(1)
  })
  it('ends a skim when the controller holding the trigger disconnects', () => {
    history.replaceState({}, '', '/watch/test')
    press(pads[0]!, 7, true)
    tick()
    pads[0] = null
    tick()
    expect(isSkimHeld()).toBe(false)
  })
  it('does not repeat navigation buttons when held outside playback', () => {
    press(pads[1]!, 7, true)
    tick(120)
    expect(dispatchCommand).toHaveBeenCalledTimes(1)
  })
  it('stops the animation loop on cleanup', () => {
    stop()
    expect(cancelAnimationFrame).toHaveBeenCalledWith(1)
  })
})

describe('combination bindings (chords and double-presses)', () => {
  it('triggers R1+L1 chord for next episode and L1 x2 double-tap for previous episode without cross-triggering', () => {
    history.replaceState({}, '', '/watch/ep1')
    setNextEpisodeBinding({ kind: 'chord', buttons: [4, 5] }) // L1 + R1
    setPrevEpisodeBinding({ kind: 'double', button: 4 }) // L1 x2

    const p = pads[0]!
    // 1. Staggered chord: hold L1, then press R1 -> fires nextEpisode immediately
    press(p, 4, true)
    tick(2)
    expect(dispatchCommand).not.toHaveBeenCalled()
    press(p, 5, true)
    tick()
    expect(dispatchCommand).toHaveBeenCalledTimes(1)
    expect(dispatchCommand).toHaveBeenLastCalledWith('nextEpisode')

    // Releasing both buttons after the chord must NOT record a tap for L1 x2
    press(p, 4, false)
    press(p, 5, false)
    tick(2)
    press(p, 4, true)
    tick()
    expect(dispatchCommand).toHaveBeenCalledTimes(1)
    press(p, 4, false)
    tick(30) // expire tap window

    // 2. Clean L1 double-tap -> fires prevEpisode on the second press
    press(p, 4, true)
    tick(2)
    press(p, 4, false)
    tick(4) // 64ms < DOUBLE_TAP_MS
    expect(dispatchCommand).toHaveBeenCalledTimes(1)
    press(p, 4, true)
    tick()
    expect(dispatchCommand).toHaveBeenCalledTimes(2)
    expect(dispatchCommand).toHaveBeenLastCalledWith('prevEpisode')
  })

  it('disambiguates an overlapping chord (L2+R2) from single skip triggers (L2/R2)', () => {
    history.replaceState({}, '', '/watch/ep1')
    setNextEpisodeBinding({ kind: 'chord', buttons: [6, 7] }) // L2 + R2 while L2=prev, R2=next

    const p = pads[0]!
    // Staggered chord within 85ms grace window fires ONLY nextEpisode (zero accidental prev skip)
    press(p, 6, true)
    tick(2) // 32ms
    expect(dispatchCommand).not.toHaveBeenCalled()
    press(p, 7, true)
    tick()
    expect(dispatchCommand).toHaveBeenCalledTimes(1)
    expect(dispatchCommand).toHaveBeenLastCalledWith('nextEpisode')
    press(p, 6, false)
    press(p, 7, false)
    tick(2)

    // Quick single tap of L2 fires prev cleanly on release
    press(p, 6, true)
    tick(2)
    press(p, 6, false)
    tick()
    expect(dispatchCommand).toHaveBeenCalledTimes(2)
    expect(dispatchCommand).toHaveBeenLastCalledWith('prev')

    // Holding L2 alone past 85ms starts skim + repeats
    press(p, 6, true)
    tick(7) // press on frame 1 + 6 held frames (96ms > CHORD_GRACE_MS)
    expect(dispatchCommand).toHaveBeenCalledTimes(3)
    expect(dispatchCommand).toHaveBeenLastCalledWith('prev')
    expect(isSkimHeld()).toBe(true)
    press(p, 6, false)
    tick()
    expect(isSkimHeld()).toBe(false)
  })

  it('disambiguates an overlapping double-tap (R2 x2) from single skip forward (R2)', () => {
    history.replaceState({}, '', '/watch/ep1')
    setNextEpisodeBinding({ kind: 'double', button: 7 }) // R2 x2 while R2=next

    const p = pads[0]!
    // Quick double-tap of R2 fires ONLY nextEpisode
    press(p, 7, true)
    tick(2)
    press(p, 7, false)
    tick(4)
    press(p, 7, true)
    tick()
    expect(dispatchCommand).toHaveBeenCalledTimes(1)
    expect(dispatchCommand).toHaveBeenLastCalledWith('nextEpisode')
    press(p, 7, false)
    tick(30)

    // Single tap of R2 fires next after the double-tap window expires
    press(p, 7, true)
    tick(2)
    press(p, 7, false)
    tick(25) // 400ms > DOUBLE_TAP_MS
    expect(dispatchCommand).toHaveBeenCalledTimes(2)
    expect(dispatchCommand).toHaveBeenLastCalledWith('next')

    // Holding R2 fires next after hold threshold and starts skim
    press(p, 7, true)
    tick(15) // 240ms > DOUBLE_HOLD_THRESHOLD_MS
    expect(dispatchCommand).toHaveBeenCalledTimes(3)
    expect(dispatchCommand).toHaveBeenLastCalledWith('next')
    expect(isSkimHeld()).toBe(true)
    press(p, 7, false)
    tick()
    expect(isSkimHeld()).toBe(false)
  })

  it('supports holding a chord bound to skip forward and stops skimming when either button is released', () => {
    history.replaceState({}, '', '/watch/ep1')
    setSkipForwardBinding({ kind: 'chord', buttons: [4, 5] })

    const p = pads[0]!
    press(p, 4, true)
    press(p, 5, true)
    tick()
    expect(dispatchCommand).toHaveBeenCalledWith('next')
    expect(isSkimHeld()).toBe(true)
    tick(35)
    expect(calls()).toBeGreaterThan(1)

    // Releasing just one button of the chord ends the skim and stops repeats
    press(p, 5, false)
    tick()
    expect(isSkimHeld()).toBe(false)
    const afterRelease = calls()
    tick(40)
    expect(calls()).toBe(afterRelease)
  })

  it('does not let episode combos interfere with L1/R1 navigation outside the player', () => {
    history.replaceState({}, '', '/series/test')
    setNextEpisodeBinding({ kind: 'chord', buttons: [4, 5] })
    setPrevEpisodeBinding({ kind: 'double', button: 4 })

    const p = pads[0]!
    // Rapid double-tap of L1 on /series/* fires prev twice immediately with 0ms delay
    press(p, 4, true)
    tick()
    expect(dispatchCommand).toHaveBeenCalledTimes(1)
    expect(dispatchCommand).toHaveBeenLastCalledWith('prev')
    press(p, 4, false)
    tick()
    press(p, 4, true)
    tick()
    expect(dispatchCommand).toHaveBeenCalledTimes(2)
    expect(dispatchCommand).toHaveBeenLastCalledWith('prev')
  })

  it('captures a chord in Settings without leaking ghost commands on release', () => {
    history.replaceState({}, '', '/settings')
    let captured: ControlBinding | null | undefined
    armBindingCapture((b) => (captured = b))

    const p = pads[0]!
    press(p, 4, true)
    tick(2)
    press(p, 5, true)
    tick()
    expect(captured).toEqual({ kind: 'chord', buttons: [4, 5] })
    expect(dispatchCommand).not.toHaveBeenCalled()

    press(p, 4, false)
    press(p, 5, false)
    tick(5)
    expect(dispatchCommand).not.toHaveBeenCalled()
  })
})
