import { AxisTracker, type NavCommand, type Direction } from './gamepad'
import {
  CHORD_GRACE_MS,
  DOUBLE_TAP_MS,
  feedCaptureEdge,
  getUserBindings,
  isCaptureArmed,
  resolveButton,
  resolveDouble,
  tickCapture,
  type BoundCommand
} from './bindings'
import { RepeatTimer } from './repeat'
import { setInputType } from './inputType'
import { dispatchCommand } from './commands'
import { isTrailerOpen } from '$lib/ui/trailerOverlay'
import { isThemePlayerOpen } from '$lib/ui/themePlayer'
import { isWtIntroOpen } from '$lib/watchTogether/intro'
import { startSkim, endSkim } from './skim'

const DOUBLE_HOLD_THRESHOLD_MS = 220
const MAX_TAP_HOLD_MS = 450

interface PendingSingle {
  cmd: NavCommand
  pressedAt: number
  releasedAt: number | null
  waitChord: boolean
  waitDouble: boolean
}

function createPadState(id: string) {
  return {
    id,
    axis: new AxisTracker(0.5, 0.3),
    repeat: new RepeatTimer({ initialDelay: 320, startInterval: 120, minInterval: 45, ramp: 1000 }),
    // separate accelerating repeat for the skip buttons: hold to fast-forward / rewind in the player.
    skipRepeat: new RepeatTimer({ initialDelay: 350, startInterval: 280, minInterval: 110, ramp: 1800 }),
    prevButtons: new Map<number, boolean>(),
    pressStartedAt: new Map<number, number>(),
    chordConsumed: new Set<number>(),
    lastTap: new Map<number, number>(),
    pendingSingle: new Map<number, PendingSingle>(),
    heldDir: null as Direction | null,
    heldDirBtn: null as number | null,
    heldSkipBtn: null as number | null,
    heldSkipChord: null as [number, number] | null,
    heldSkipCmd: null as NavCommand | null
  }
}

const isDirection = (cmd: NavCommand | null): cmd is Direction =>
  cmd === 'up' || cmd === 'down' || cmd === 'left' || cmd === 'right'

const isEpisodeStep = (cmd: BoundCommand): boolean => cmd === 'nextEpisode' || cmd === 'prevEpisode'

export function startGamepadPoller() {
  // Edge detection and hold timers belong to a controller, never to the whole frame.
  const states = new Map<number, ReturnType<typeof createPadState>>()
  let raf = 0

  const now = () => performance.now()
  const dispatch = (cmd: NavCommand) => dispatchCommand(cmd)

  const clearSkipHold = (state: ReturnType<typeof createPadState>) => {
    if (state.heldSkipBtn === null && state.heldSkipChord === null) return
    state.heldSkipBtn = null
    state.heldSkipChord = null
    state.heldSkipCmd = null
    state.skipRepeat.release()
    endSkim()
  }

  const fireAndStartHold = (
    state: ReturnType<typeof createPadState>,
    cmd: NavCommand,
    t: number,
    source: { button: number } | { chord: [number, number] } | null
  ) => {
    const inWatch = location.pathname.startsWith('/watch/')
    const inTrailer = isTrailerOpen()
    // Mark the hold before the first skip so the player waits for release instead of seeking mid-hold.
    if ((cmd === 'next' || cmd === 'prev') && inWatch && source) startSkim(t)
    dispatch(cmd)
    if (!source) return
    if ('button' in source) {
      if (isDirection(cmd)) {
        if (inTrailer && (cmd === 'left' || cmd === 'right')) {
          state.heldSkipBtn = source.button
          state.heldSkipChord = null
          state.heldSkipCmd = cmd
          state.skipRepeat.press(t)
        } else {
          state.heldDirBtn = source.button
          state.heldDir = cmd
          state.repeat.press(t)
        }
      } else if ((cmd === 'next' || cmd === 'prev') && (inWatch || inTrailer)) {
        state.heldSkipBtn = source.button // start the hold -> continuous scrub
        state.heldSkipChord = null
        state.heldSkipCmd = cmd
        state.skipRepeat.press(t)
      }
    } else if ((cmd === 'next' || cmd === 'prev') && (inWatch || inTrailer)) {
      state.heldSkipBtn = null
      state.heldSkipChord = source.chord
      state.heldSkipCmd = cmd
      state.skipRepeat.press(t)
    }
  }

  const loop = () => {
    const t = now()
    tickCapture(t)
    const pads = navigator.getGamepads?.() ?? []
    const connected = new Set<number>()
    for (const pad of pads) {
      if (!pad || !pad.connected) continue
      connected.add(pad.index)
      let state = states.get(pad.index)
      if (!state || state.id !== pad.id) {
        if (state && (state.heldSkipBtn !== null || state.heldSkipChord !== null)) endSkim()
        state = createPadState(pad.id)
        states.set(pad.index, state)
      }
      const { axis, repeat, skipRepeat, prevButtons } = state
      setInputType('dpad')

      // Collect edges for this frame so 2-button chords and double-taps are evaluated cleanly.
      const rising: number[] = []
      const falling: number[] = []
      const currentlyPressed = new Set<number>()
      pad.buttons.forEach((b, i) => {
        const pressed = b.pressed
        const wasPressed = prevButtons.get(i) ?? false
        if (pressed) currentlyPressed.add(i)
        if (pressed && !wasPressed) rising.push(i)
        else if (!pressed && wasPressed) falling.push(i)
      })

      // While Settings is capturing a binding, route every button edge to capture and suppress commands.
      if (isCaptureArmed()) {
        state.pendingSingle.clear()
        state.lastTap.clear()
        clearSkipHold(state)
        for (const i of rising) feedCaptureEdge(i, true, t)
        for (const i of falling) feedCaptureEdge(i, false, t)
        // If capture just finished while buttons are still held, suppress their upcoming release edges.
        if (!isCaptureArmed()) {
          for (const i of currentlyPressed) state.chordConsumed.add(i)
        }
        pad.buttons.forEach((b, i) => prevButtons.set(i, b.pressed))
        continue
      }

      const inWatchPlayer = location.pathname.startsWith('/watch/') && !isThemePlayerOpen() && !isTrailerOpen()
      const userBindings = getUserBindings().filter((u) => !isEpisodeStep(u.cmd) || inWatchPlayer)
      const activeChords = userBindings.filter(
        (u): u is { cmd: BoundCommand; binding: { kind: 'chord'; buttons: [number, number] } } => u.binding.kind === 'chord'
      )
      const hasActiveChordWith = (btn: number) => activeChords.some((u) => u.binding.buttons[0] === btn || u.binding.buttons[1] === btn)
      const activeDoubleFor = (btn: number): BoundCommand | null => {
        const d = resolveDouble(btn)
        return d && (!isEpisodeStep(d) || inWatchPlayer) ? d : null
      }

      for (const i of rising) state.pressStartedAt.set(i, t)

      // 1. Evaluate 2-button chords first (works for both simultaneous and staggered holds).
      for (const { cmd, binding } of activeChords) {
        const [a, b] = binding.buttons
        if (!currentlyPressed.has(a) || !currentlyPressed.has(b)) continue
        if (!rising.includes(a) && !rising.includes(b)) continue
        if (state.chordConsumed.has(a) && state.chordConsumed.has(b)) continue
        state.chordConsumed.add(a)
        state.chordConsumed.add(b)
        state.pendingSingle.delete(a)
        state.pendingSingle.delete(b)
        state.lastTap.delete(a)
        state.lastTap.delete(b)
        if (state.heldSkipBtn === a || state.heldSkipBtn === b) clearSkipHold(state)
        fireAndStartHold(state, cmd, t, { chord: [a, b] })
      }

      // 2. Process remaining rising edges (double-taps and single presses).
      for (const i of rising) {
        if (state.chordConsumed.has(i)) continue

        // Modal overrides for Y take priority over user bindings.
        if (i === 3 && isThemePlayerOpen()) {
          dispatch('karaoke')
          continue
        }
        if (i === 3 && isWtIntroOpen()) {
          dispatch('skipIntro')
          continue
        }

        const doubleCmd = activeDoubleFor(i)
        if (doubleCmd) {
          const prevTapAt = state.lastTap.get(i)
          if (prevTapAt !== undefined && t - prevTapAt <= DOUBLE_TAP_MS) {
            state.lastTap.delete(i)
            state.pendingSingle.delete(i)
            fireAndStartHold(state, doubleCmd, t, { button: i })
            continue
          }
        }

        let cmd = resolveButton(i)
        if (cmd && (cmd === 'nextEpisode' || cmd === 'prevEpisode') && !inWatchPlayer) cmd = null
        // On /home, /watchlist, and /series/*, L1/R1 (4/5) always cycle hero/tabs/seasons when not single-bound.
        if (!cmd && (location.pathname === '/home' || location.pathname === '/watchlist' || location.pathname.startsWith('/series/'))) {
          if (i === 4) cmd = 'prev'
          else if (i === 5) cmd = 'next'
        }

        const waitChord = hasActiveChordWith(i)
        const waitDouble = doubleCmd !== null
        if (cmd && (waitChord || waitDouble)) {
          // Briefly hold off single-press dispatch so a chord or double-tap using this button doesn't misfire it.
          state.pendingSingle.set(i, { cmd, pressedAt: t, releasedAt: null, waitChord, waitDouble })
        } else if (cmd) {
          fireAndStartHold(state, cmd, t, { button: i })
        }
      }

      // 3. Process falling edges (releases).
      for (const i of falling) {
        if (state.heldSkipChord && (state.heldSkipChord[0] === i || state.heldSkipChord[1] === i)) {
          clearSkipHold(state)
        }
        if (i === state.heldDirBtn) {
          state.heldDirBtn = null
          state.heldDir = null
          repeat.release()
        }
        if (i === state.heldSkipBtn) {
          clearSkipHold(state)
        }

        const wasChord = state.chordConsumed.delete(i)
        const startedAt = state.pressStartedAt.get(i)
        state.pressStartedAt.delete(i)

        if (!wasChord) {
          const pending = state.pendingSingle.get(i)
          if (pending) {
            if (pending.waitDouble) {
              pending.releasedAt = t
              state.lastTap.set(i, t)
            } else {
              // Released cleanly before the chord grace window expired without a 2nd button -> fire single tap now.
              state.pendingSingle.delete(i)
              fireAndStartHold(state, pending.cmd, t, null)
            }
          } else if (activeDoubleFor(i) && startedAt !== undefined && t - startedAt <= MAX_TAP_HOLD_MS) {
            state.lastTap.set(i, t)
          }
        }
      }

      // 4. Flush pending single presses whose chord/double-tap disambiguation windows have expired.
      for (const [i, pending] of state.pendingSingle) {
        if (pending.releasedAt === null) {
          const holdDelay = pending.waitDouble ? DOUBLE_HOLD_THRESHOLD_MS : CHORD_GRACE_MS
          if (currentlyPressed.has(i) && t - pending.pressedAt >= holdDelay) {
            state.pendingSingle.delete(i)
            state.lastTap.delete(i)
            fireAndStartHold(state, pending.cmd, t, { button: i })
          }
        } else if (t - pending.releasedAt >= DOUBLE_TAP_MS) {
          state.pendingSingle.delete(i)
          state.lastTap.delete(i)
          fireAndStartHold(state, pending.cmd, t, null)
        }
      }

      // 5. Tick active held repeats (D-pad, single skip, and chord skip).
      if (state.heldDirBtn !== null && currentlyPressed.has(state.heldDirBtn) && !rising.includes(state.heldDirBtn)) {
        if (state.heldDir && repeat.tick(t)) dispatch(state.heldDir)
      }
      if (state.heldSkipBtn !== null && currentlyPressed.has(state.heldSkipBtn) && !rising.includes(state.heldSkipBtn)) {
        if (skipRepeat.tick(t) && state.heldSkipCmd) dispatch(state.heldSkipCmd)
      } else if (
        state.heldSkipChord !== null &&
        currentlyPressed.has(state.heldSkipChord[0]) &&
        currentlyPressed.has(state.heldSkipChord[1]) &&
        !rising.includes(state.heldSkipChord[0]) &&
        !rising.includes(state.heldSkipChord[1])
      ) {
        if (skipRepeat.tick(t) && state.heldSkipCmd) dispatch(state.heldSkipCmd)
      }

      pad.buttons.forEach((b, i) => prevButtons.set(i, b.pressed))

      // left stick -> direction with hysteresis + accelerating repeat (skipped while a D-pad button is held)
      if (state.heldDirBtn === null) {
        const dir = axis.update(pad.axes[0] ?? 0, pad.axes[1] ?? 0)
        if (dir) {
          state.heldDir = dir
          repeat.press(t)
          dispatch(dir)
        }
        const mag = Math.hypot(pad.axes[0] ?? 0, pad.axes[1] ?? 0)
        if (mag < 0.3) {
          state.heldDir = null
          repeat.release()
        }
        if (state.heldDir && repeat.tick(t)) dispatch(state.heldDir)
      }
    }
    // A disconnected pad must not leave held buttons or repeat timers behind.
    for (const [index, state] of states) {
      if (connected.has(index)) continue
      if (state.heldSkipBtn !== null || state.heldSkipChord !== null) endSkim()
      states.delete(index)
    }
    raf = requestAnimationFrame(loop)
  }
  raf = requestAnimationFrame(loop)
  return () => {
    cancelAnimationFrame(raf)
  }
}
