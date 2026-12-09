// Keeps focused text inputs visible above SteamOS's bottom-docked on-screen keyboard.
// Under gamescope the Steam OSK renders as an external overlay without shrinking Electron's
// window height, so fields in the lower half of the 1280x800 (853x533 logical) viewport would
// otherwise be hidden behind the keyboard. Shifting #app-content upward while a lower text
// field has focus (ONLY when running under Steam and ONLY when the input actually enters the
// keyboard zone) keeps the caret and typed text visible, and immediately restores on dismiss.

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
 * Computes how many CSS px to lift `#app-content` upward so the focused input clears
 * the bottom-docked Steam OSK without shifting inputs that are already uncovered.
 */
export function computeOskLift(
  rectTop: number,
  rectBottom: number,
  viewportHeight: number,
  currentShift = 0,
  reportedKeyboardHeight = 0
): number {
  if (viewportHeight <= 0) return 0
  const origTop = rectTop + currentShift
  const origBottom = rectBottom + currentShift
  // If Chromium/OS reports an explicit virtualKeyboard height, use it; otherwise assume
  // the SteamOS bottom keyboard occupies roughly the lower ~52% of the handheld screen.
  const safeBottom =
    reportedKeyboardHeight > 0
      ? Math.max(88, Math.floor(viewportHeight - reportedKeyboardHeight - 16))
      : Math.floor(viewportHeight * 0.48)
  if (origBottom <= safeBottom) return 0
  const minTop = 44 // keep the field's label visible above the input
  const needed = origBottom - safeBottom
  const maxLift = Math.max(0, origTop - minTop)
  return Math.round(Math.min(needed, maxLift))
}

function getVirtualKeyboard(): {
  boundingRect?: DOMRectReadOnly
  addEventListener?: (type: string, fn: () => void) => void
  removeEventListener?: (type: string, fn: () => void) => void
} | null {
  if (typeof navigator === 'undefined') return null
  return ((navigator as unknown as { virtualKeyboard?: unknown }).virtualKeyboard as any) ?? null
}

export function startOskAvoidance(): () => void {
  const onSteam = typeof window !== 'undefined' && !!window.cr?.steam
  let currentShift = 0
  let clearTimer: ReturnType<typeof setTimeout> | null = null
  let pendingCheck: number | null = null
  let windowWasBlurred = false
  let vkWasOpen = false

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

  function dismissActiveInput(reason: string) {
    const active = document.activeElement
    if (isTextInput(active)) {
      window.cr?.log(`[osk] dismiss (${reason}) id=${active.id}`)
      active.blur()
    }
    restore()
  }

  function liftFor(el: HTMLInputElement | HTMLTextAreaElement) {
    if (!onSteam) return
    const container = getContainer()
    if (!container || !container.contains(el)) {
      restore()
      return
    }
    cancelTimers()
    const vkHeight = getVirtualKeyboard()?.boundingRect?.height ?? 0
    const rect = el.getBoundingClientRect()
    const nextShift = computeOskLift(rect.top, rect.bottom, window.innerHeight, currentShift, vkHeight)
    window.cr?.log(
      `[osk] focusin id=${el.id} rect=${Math.round(rect.top)}..${Math.round(rect.bottom)} vh=${window.innerHeight} vk=${Math.round(vkHeight)} shift=${nextShift}`
    )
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
      windowWasBlurred = false
      liftFor(e.target)
      if (onSteam) window.cr?.openKeyboard?.()
    } else if (currentShift > 0) {
      restore()
    }
  }

  const onFocusOut = (e: FocusEvent) => {
    if (isTextInput(e.target)) {
      window.cr?.log(`[osk] focusout id=${e.target.id}`)
    }
    if (currentShift === 0) return
    if (pendingCheck !== null) cancelAnimationFrame(pendingCheck)
    pendingCheck = requestAnimationFrame(() => {
      pendingCheck = null
      const active = document.activeElement
      if (isTextInput(active)) liftFor(active)
      else restore()
    })
  }

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Escape' && isTextInput(document.activeElement)) {
      dismissActiveInput('Escape')
    }
  }

  const handleWindowFocusChange = (focused: boolean, source: string) => {
    if (!focused) {
      if (isTextInput(document.activeElement)) {
        windowWasBlurred = true
        window.cr?.log(`[osk] ${source}:blur while input focused`)
      }
      return
    }
    if (windowWasBlurred) {
      windowWasBlurred = false
      if (isTextInput(document.activeElement)) {
        dismissActiveInput(`${source}:refocus`)
      } else {
        restore()
      }
    }
  }

  const onWinBlur = () => handleWindowFocusChange(false, 'win')
  const onWinFocus = () => handleWindowFocusChange(true, 'win')
  const stopElectronFocus = window.cr?.onWindowFocus?.((focused) => handleWindowFocusChange(focused, 'ipc'))

  const vk = getVirtualKeyboard()
  const onVkGeometryChange = () => {
    const h = vk?.boundingRect?.height ?? 0
    window.cr?.log(`[osk] vk geometrychange h=${Math.round(h)}`)
    if (h > 0) {
      vkWasOpen = true
      const active = document.activeElement
      if (isTextInput(active)) liftFor(active)
    } else if (vkWasOpen) {
      vkWasOpen = false
      dismissActiveInput('vk:closed')
    }
  }

  const onOskDismissEvent = () => {
    if (currentShift > 0) restore()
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
  window.addEventListener('keydown', onKeyDown, true)
  window.addEventListener('blur', onWinBlur)
  window.addEventListener('focus', onWinFocus)
  window.addEventListener('resize', onResize)
  window.addEventListener('popstate', onPopState)
  window.addEventListener('cr:osk-dismiss', onOskDismissEvent)
  vk?.addEventListener?.('geometrychange', onVkGeometryChange)

  return () => {
    cancelTimers()
    stopElectronFocus?.()
    document.removeEventListener('focusin', onFocusIn, true)
    document.removeEventListener('focusout', onFocusOut, true)
    window.removeEventListener('keydown', onKeyDown, true)
    window.removeEventListener('blur', onWinBlur)
    window.removeEventListener('focus', onWinFocus)
    window.removeEventListener('resize', onResize)
    window.removeEventListener('popstate', onPopState)
    window.removeEventListener('cr:osk-dismiss', onOskDismissEvent)
    vk?.removeEventListener?.('geometrychange', onVkGeometryChange)
    const container = getContainer()
    if (container && currentShift > 0) {
      container.style.transform = ''
      container.style.transition = ''
    }
    currentShift = 0
  }
}
