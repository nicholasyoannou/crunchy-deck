import {
  nearestInDirection,
  resolveOverride,
  type Direction,
  type Focusable,
  type Overrides
} from './spatial'

export function focusables(scope: ParentNode = document): Focusable[] {
  return Array.from(scope.querySelectorAll<HTMLElement>('[data-focusable]'))
    .filter((e) => e.offsetParent !== null || e.getClientRects().length > 0)
    .filter((e) => !e.closest('[inert]')) // skip elements under an open overlay's inert subtree
    .map((e) => {
      const r = e.getBoundingClientRect()
      return { id: e.id, rect: { x: r.x, y: r.y, width: r.width, height: r.height } }
    })
}

function readOverrides(e: HTMLElement): Overrides {
  const o: Overrides = {}
  for (const d of ['up', 'down', 'left', 'right'] as Direction[]) {
    const sel = e.getAttribute(`data-${d}`)
    if (sel) {
      const t = document.querySelector<HTMLElement>(sel)
      if (t?.id) o[d] = t.id
    }
  }
  return o
}

// First non-input focusable not sealed under an open overlay's [inert] subtree.
// Prefers non-inputs so moving focus after dismissing the Steam OSK never snaps back into a text field.
function firstFocusable(): HTMLElement | null {
  const all = Array.from(document.querySelectorAll<HTMLElement>('[data-focusable]')).filter(
    (e) => !e.closest('[inert]')
  )
  return all.find((e) => e.tagName !== 'INPUT' && e.tagName !== 'TEXTAREA') ?? all[0] ?? null
}

function findVerticalScroller(el: HTMLElement): HTMLElement | null {
  let p = el.parentElement
  while (p && p !== document.body) {
    const oy = getComputedStyle(p).overflowY
    if ((oy === 'auto' || oy === 'scroll') && p.scrollHeight > p.clientHeight + 2) return p
    p = p.parentElement
  }
  return null
}

function loadingSectionRects(scope: ParentNode): DOMRect[] {
  return Array.from(scope.querySelectorAll<HTMLElement>('[data-loading-section]'))
    .filter((e) => !e.closest('[inert]') && (e.offsetParent !== null || e.getClientRects().length > 0))
    .map((e) => e.getBoundingClientRect())
    .filter((r) => r.height > 0)
}

function hasLoadingSectionBetween(
  scope: ParentNode,
  fromRect: DOMRect,
  toRect: DOMRect,
  direction: 'up' | 'down'
): boolean {
  for (const r of loadingSectionRects(scope)) {
    if (direction === 'down' && r.top >= fromRect.bottom - 4 && r.top < toRect.top - 4) return true
    if (direction === 'up' && r.bottom <= fromRect.top + 4 && r.bottom > toRect.bottom + 4) return true
  }
  return false
}

function hasLoadingSectionBelow(scope: ParentNode, refRect: DOMRect): boolean {
  return loadingSectionRects(scope).some((r) => r.top >= refRect.bottom - 4)
}

export function moveFocus(direction: Direction): boolean {
  const active = document.activeElement as HTMLElement | null
  if (!active || !active.id || active.id === 'app-content') {
    const first = firstFocusable()
    first?.focus()
    return !!first
  }
  const override = resolveOverride(readOverrides(active), direction)
  const targetId = override ?? nearestInDirection(active.id, focusables(), direction)
  if (!targetId) {
    // Already on the topmost/bottommost focusable: still reveal any non-focusable header/footer text,
    // unless a skeleton section is still loading below (don't scroll past loading sections).
    if (direction === 'up' || direction === 'down') {
      const sc = findVerticalScroller(active)
      if (sc) {
        if (direction === 'down' && hasLoadingSectionBelow(sc, active.getBoundingClientRect())) {
          return false
        }
        const edge = direction === 'up' ? 0 : sc.scrollHeight
        if (Math.abs(sc.scrollTop - edge) > 2) sc.scrollTo?.({ top: edge, behavior: 'smooth' })
      }
    }
    return false
  }
  const target = document.getElementById(targetId)
  if (!target) return false
  // Wait for skeleton sections between active and target instead of skipping over loading rows.
  if (!override && (direction === 'up' || direction === 'down')) {
    const sc = findVerticalScroller(active)
    const scope: ParentNode = sc && sc.contains(target) ? sc : document
    if (hasLoadingSectionBetween(scope, active.getBoundingClientRect(), target.getBoundingClientRect(), direction)) {
      return false
    }
  }
  target.focus()
  if (target.hasAttribute('data-scroll-top')) {
    // Hero controls: reveal the WHOLE hero by snapping the nearest scroll container to the very top,
    // rather than bringing the button into 'nearest' view (which leaves the hero art clipped).
    let p = target.parentElement
    while (p && p !== document.body) {
      const oy = getComputedStyle(p).overflowY
      if (oy === 'auto' || oy === 'scroll') {
        p.scrollTo?.({ top: 0, behavior: 'smooth' })
        break
      }
      p = p.parentElement
    }
  } else if (direction === 'up' || direction === 'down') {
    const sc = findVerticalScroller(target)
    if (sc) {
      const inScroller = focusables(sc)
      const tRect = target.getBoundingClientRect()
      const atTop = direction === 'up' && !inScroller.some((f) => f.rect.y < tRect.top - 4)
      const atBottom =
        direction === 'down' &&
        !inScroller.some((f) => f.rect.y + f.rect.height > tRect.bottom + 4) &&
        !hasLoadingSectionBelow(sc, tRect)
      if (atTop) {
        sc.scrollTo?.({ top: 0, behavior: 'smooth' })
        return true
      }
      if (atBottom) {
        sc.scrollTo?.({ top: sc.scrollHeight, behavior: 'smooth' })
        return true
      }
    }
    // optional-chain: jsdom (tests) has no scrollIntoView; browsers do
    target.scrollIntoView?.({ block: 'nearest', inline: 'center', behavior: 'smooth' })
  } else {
    target.scrollIntoView?.({ block: 'nearest', inline: 'center', behavior: 'smooth' })
  }
  return true
}

// never-null guard: call from an interval/rAF in the app shell
export function ensureFocus() {
  // Home intentionally starts with nothing focused (so the hero carousel auto-advances); the first
  // D-pad press resolves focus by intent (commands.ts homeIntent), so don't grab it back here.
  if (location.pathname === '/home') return
  const a = document.activeElement
  if (!a || a === document.body) {
    // Never auto-focus text inputs from the background guard: on Steam Deck Gaming Mode, dismissing
    // the Steam on-screen keyboard blurs the input, and re-focusing it immediately re-opens the OSK.
    const next =
      Array.from(document.querySelectorAll<HTMLElement>('[data-focusable]')).find(
        (e) => !e.closest('[inert]') && e.tagName !== 'INPUT' && e.tagName !== 'TEXTAREA'
      ) ?? null
    next?.focus()
  }
}
