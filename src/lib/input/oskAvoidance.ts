// Keeps focused text inputs visible above SteamOS's bottom-docked on-screen keyboard.
// Under gamescope the Steam OSK renders as an external overlay without shrinking Electron's
// window height, so fields in the lower half of the 1280x800 (853x533 logical) viewport would
// otherwise be hidden behind the keyboard. Shifting #app-content upward while a lower text
// field has focus keeps the caret and typed text in the upper ~40% of the screen.

const NON_TEXT_INPUT_TYPES = new Set([
  'button',
  'submit',
  'reset',
  'checkbox',
  'radio',
  'range',
  'color',
  'file',
  'hidden',
  'image'
])

export function isTextInput(el: EventTarget | null): el is HTMLInputElement | HTMLTextAreaElement {
  if (!el || !(el instanceof HTMLElement)) return false
  if (el.tagName === 'TEXTAREA') {
    const ta = el as HTMLTextAreaElement
    return !ta.disabled && !ta.readOnly
  }
  if (el.tagName === 'INPUT') {
    const input = el as HTMLInputElement
    const type = (input.type || 'text').toLowerCase()
    return !NON_TEXT_INPUT_TYPES.has(type) && !input.disabled && !input.readOnly
  }
  return false
}

/**
 * Computes how many CSS px to lift `#app-content` upward so the focused input sits above
 * the bottom-docked Steam OSK (~55% of viewport height) without pushing the input off-top.
 */
export function computeOskLift(
  rectTop: number,
  rectBottom: number,
  viewportHeight: number,
  currentShift = 0
): number {
  if (viewportHeight <= 0) return 0
  const origTop = rectTop + currentShift
  const origBottom = rectBottom + currentShift
  const safeBottom = Math.floor(viewportHeight * 0.4)
  if (origBottom <= safeBottom) return 0
  const minTop = 44 // keep the field's label visible above the input
  const needed = origBottom - safeBottom
  const maxLift = Math.max(0, origTop - minTop)
  return Math.round(Math.min(needed, maxLift))
}

export function startOskAvoidance(): () => void {
  let currentShift = 0
  let clearTimer: ReturnType<typeof setTimeout> | null = null
  let pendingCheck: number | null = null

  const getContainer = () => document.getElementById('app-content')

  function cancelTimers() {
    if (clearTimer !== null) {
      clearTimeout(clearTimer)
      clearTimer = null
    }
    if (pendingCheck !== null) {
      cancelAnimationFrame(pendingCheck)
      pendingCheck = null
    }
  }

  function restore() {
    const container = getContainer()
    if (!container || currentShift === 0) {
      currentShift = 0
      return
    }
    currentShift = 0
    container.style.transition = 'transform 180ms ease-out'
    container.style.transform = 'translateY(0px)'
    clearTimer = setTimeout(() => {
      clearTimer = null
      if (currentShift === 0) {
        container.style.transform = ''
        container.style.transition = ''
      }
    }, 200)
  }

  function liftFor(el: HTMLInputElement | HTMLTextAreaElement) {
    const container = getContainer()
    if (!container || !container.contains(el)) {
      restore()
      return
    }
    cancelTimers()
    const rect = el.getBoundingClientRect()
    const nextShift = computeOskLift(rect.top, rect.bottom, window.innerHeight, currentShift)
    if (nextShift <= 0) {
      restore()
      return
    }
    currentShift = nextShift
    container.style.transition = 'transform 180ms ease-out'
    container.style.transform = `translateY(-${nextShift}px)`
  }

  const onFocusIn = (e: FocusEvent) => {
    if (isTextInput(e.target)) {
      liftFor(e.target)
    } else if (currentShift > 0) {
      restore()
    }
  }

  const onFocusOut = () => {
    if (currentShift === 0) return
    if (pendingCheck !== null) cancelAnimationFrame(pendingCheck)
    pendingCheck = requestAnimationFrame(() => {
      pendingCheck = null
      const active = document.activeElement
      if (isTextInput(active)) liftFor(active)
      else restore()
    })
  }

  const onResize = () => {
    const active = document.activeElement
    if (isTextInput(active)) liftFor(active)
    else if (currentShift > 0) restore()
  }

  const onPopState = () => {
    if (currentShift > 0 && !isTextInput(document.activeElement)) restore()
  }

  document.addEventListener('focusin', onFocusIn, true)
  document.addEventListener('focusout', onFocusOut, true)
  window.addEventListener('resize', onResize)
  window.addEventListener('popstate', onPopState)

  return () => {
    cancelTimers()
    document.removeEventListener('focusin', onFocusIn, true)
    document.removeEventListener('focusout', onFocusOut, true)
    window.removeEventListener('resize', onResize)
    window.removeEventListener('popstate', onPopState)
    const container = getContainer()
    if (container && currentShift > 0) {
      container.style.transform = ''
      container.style.transition = ''
    }
    currentShift = 0
  }
}
