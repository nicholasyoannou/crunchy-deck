import { AxisTracker, type NavCommand, type Direction } from './gamepad'
import { resolveButton, feedCapture } from './bindings'
import { RepeatTimer } from './repeat'
import { setInputType } from './inputType'
import { dispatchCommand } from './commands'
import { isTrailerOpen } from '$lib/ui/trailerOverlay'
import { isThemePlayerOpen } from '$lib/ui/themePlayer'
import { isWtIntroOpen } from '$lib/watchTogether/intro'
import { startSkim, endSkim } from './skim'

function createPadState(id: string) {
  return {
    id,
    axis: new AxisTracker(0.5, 0.3),
    repeat: new RepeatTimer({ initialDelay: 320, startInterval: 120, minInterval: 45, ramp: 1000 }),
    // separate accelerating repeat for the skip buttons: hold to fast-forward / rewind in the player.
    skipRepeat: new RepeatTimer({ initialDelay: 350, startInterval: 280, minInterval: 110, ramp: 1800 }),
    prevButtons: new Map<number, boolean>(),
    heldDir: null as Direction | null,
    heldDirBtn: null as number | null,
    heldSkipBtn: null as number | null,
    heldSkipCmd: null as NavCommand | null
  }
}

const isDirection = (cmd: NavCommand | null): cmd is Direction =>
  cmd === 'up' || cmd === 'down' || cmd === 'left' || cmd === 'right'

export function startGamepadPoller() {
  // Edge detection and hold timers belong to a controller, never to the whole frame.
  const states = new Map<number, ReturnType<typeof createPadState>>()
  let raf = 0

  const now = () => performance.now()

  const dispatch = (cmd: NavCommand) => dispatchCommand(cmd)

  const loop = () => {
    const pads = navigator.getGamepads?.() ?? []
    const connected = new Set<number>()
    for (const pad of pads) {
      if (!pad || !pad.connected) continue
      connected.add(pad.index)
      let state = states.get(pad.index)
      if (!state || state.id !== pad.id) {
        if (state?.heldSkipBtn != null) endSkim()
        state = createPadState(pad.id)
        states.set(pad.index, state)
      }
      const { axis, repeat, skipRepeat, prevButtons } = state
      setInputType('dpad')

      // buttons: fire on rising edge; HOLD D-pad directions to repeat in menus/lists, and HOLD skip
      // buttons to fast-forward/rewind in the player.
      pad.buttons.forEach((b, i) => {
        const pressed = b.pressed
        const wasPressed = prevButtons.get(i) ?? false
        if (pressed && !wasPressed) {
          // a Settings rebind capture eats the next press; otherwise resolve (nav map first, then user
          // skip binds) and dispatch. On /home, L1/R1 (4/5) always cycle the hero banner even when
          // skip is bound to L2/R2.
          if (!feedCapture(i)) {
            let cmd = resolveButton(i)
            if (!cmd && (location.pathname === '/home' || location.pathname === '/watchlist' || location.pathname.startsWith('/series/'))) {
              if (i === 4) cmd = 'prev'
              else if (i === 5) cmd = 'next'
            }
            if (i === 3 && isThemePlayerOpen()) cmd = 'karaoke' // Y, whatever it's bound to elsewhere
            if (i === 3 && isWtIntroOpen()) cmd = 'skipIntro'
            // Mark the hold before the first skip so the player waits for release instead of seeking mid-hold.
            if ((cmd === 'next' || cmd === 'prev') && location.pathname.startsWith('/watch/')) startSkim(now())
            if (cmd) dispatch(cmd)
            const inTrailer = isTrailerOpen()
            if (isDirection(cmd)) {
              if (inTrailer && (cmd === 'left' || cmd === 'right')) {
                state.heldSkipBtn = i
                state.heldSkipCmd = cmd
                skipRepeat.press(now())
              } else {
                state.heldDirBtn = i
                state.heldDir = cmd
                repeat.press(now())
              }
            } else if ((cmd === 'next' || cmd === 'prev') && (location.pathname.startsWith('/watch/') || inTrailer)) {
              state.heldSkipBtn = i // start the hold -> continuous scrub
              state.heldSkipCmd = cmd
              skipRepeat.press(now())
            }
          }
        } else if (pressed && wasPressed && i === state.heldDirBtn) {
          if (state.heldDir && repeat.tick(now())) dispatch(state.heldDir)
        } else if (!pressed && wasPressed && i === state.heldDirBtn) {
          state.heldDirBtn = null
          state.heldDir = null
          repeat.release()
        } else if (pressed && wasPressed && i === state.heldSkipBtn) {
          if (skipRepeat.tick(now()) && state.heldSkipCmd) dispatch(state.heldSkipCmd) // repeat while held
        } else if (!pressed && wasPressed && i === state.heldSkipBtn) {
          state.heldSkipBtn = null // released -> stop scrubbing
          skipRepeat.release()
          endSkim()
        }
        prevButtons.set(i, pressed)
      })

      // left stick -> direction with hysteresis + accelerating repeat (skipped while a D-pad button is held)
      if (state.heldDirBtn === null) {
        const dir = axis.update(pad.axes[0] ?? 0, pad.axes[1] ?? 0)
        if (dir) {
          state.heldDir = dir
          repeat.press(now())
          dispatch(dir)
        }
        const mag = Math.hypot(pad.axes[0] ?? 0, pad.axes[1] ?? 0)
        if (mag < 0.3) {
          state.heldDir = null
          repeat.release()
        }
        if (state.heldDir && repeat.tick(now())) dispatch(state.heldDir)
      }
    }
    // A disconnected pad must not leave held buttons or repeat timers behind.
    for (const [index, state] of states) {
      if (connected.has(index)) continue
      if (state.heldSkipBtn !== null) endSkim()
      states.delete(index)
    }
    raf = requestAnimationFrame(loop)
  }
  raf = requestAnimationFrame(loop)
  return () => {
    cancelAnimationFrame(raf)
  }
}
