import { moveFocus } from './navigate'
import type { NavCommand } from './gamepad'
import { isNavOpen, isExitOpen, openNav, closeNav, openExit, closeExit } from '$lib/nav/overlays'
import { isPickerOpen, closePicker } from '$lib/ui/picker'
import { isEpisodeOptionsOpen, closeEpisodeOptions, backEpisodeOptions } from '$lib/ui/episodeOptions'
import { isTrailerOpen, closeTrailerOverlay } from '$lib/ui/trailerOverlay'
import { isThemePlayerOpen, closeThemePlayer } from '$lib/ui/themePlayer'
import { getSkipSeconds } from '$lib/playback/skip'
import { moduleConsentOpen } from '$lib/downloads/store'
import { isSteamChordActive } from './steamChord'
import { isJoinMomentBlocking, dismissJoinMoment } from '$lib/watchTogether/joinMoment'
import { hasPendingJoinRequests } from '$lib/watchTogether/session'
import { isWtIntroOpen, stepWtIntro, closeWtIntro, introHandlesSetup } from '$lib/watchTogether/intro'

// A focused region that scrolls (the Widevine module's licence, for instance) scrolls with Up/Down.
// At its edge in that direction it hands focus on to the element named there, if any, so a long
// text cannot trap the D-pad.
function scrollRegion(cmd: 'up' | 'down'): boolean {
  const a = document.activeElement as HTMLElement | null
  if (!a || a.dataset.scroll === undefined) return false
  const atEdge = cmd === 'down' ? a.scrollTop + a.clientHeight >= a.scrollHeight - 2 : a.scrollTop <= 0
  if (atEdge) {
    const next = document.querySelector<HTMLElement>(a.getAttribute(`data-${cmd}`) ?? '')
    if (next) {
      next.focus()
      return true
    }
  }
  a.scrollBy({ top: (cmd === 'down' ? 1 : -1) * Math.max(40, a.clientHeight * 0.85), behavior: 'smooth' })
  return true
}

// When the video player's scrub bar is focused, Left/Right SEEK instead of moving focus.
function playerSeek(delta: number): boolean {
  const a = document.activeElement as HTMLElement | null
  if (a && a.dataset.playerSeek !== undefined) {
    window.dispatchEvent(new CustomEvent('cr:seek', { detail: delta }))
    return true
  }
  return false
}

// L1/R1 anywhere in the player skip by the user-configured interval (default 3s).
function playerSkip(delta: number): boolean {
  if (!location.pathname.startsWith('/watch/')) return false // /watch/[id] only — NOT /watchlist
  // Holding the Steam button runs a Steam chord (Steam+shoulder etc.); don't let the shoulder press
  // that leaks through also fast-forward the video. Consume it (return true) so it neither seeks nor
  // falls through to moving focus.
  if (isSteamChordActive()) {
    window.cr?.log('[skip] suppressed (steam chord)')
    return true
  }
  window.dispatchEvent(new CustomEvent('cr:seek', { detail: delta }))
  return true
}

function firstLoadedHomeCard(): HTMLElement | null {
  for (const section of Array.from(document.querySelectorAll<HTMLElement>('#app-content section'))) {
    if (section.classList.contains('hidden')) continue
    // Wait for the top visible row to finish loading instead of jumping past it to a lower row.
    if (section.hasAttribute('data-loading-section')) return null
    const card = section.querySelector<HTMLElement>('[data-focusable]')
    if (card) return card
  }
  return null
}

// Home starts with NOTHING focused so the hero carousel auto-advances. Resolve the first D-pad press
// by intent: up/right -> hero, down -> first loaded row, left -> menu. Once something real is focused,
// fall through to normal spatial nav.
function homeIntent(cmd: NavCommand): boolean {
  if (location.pathname !== '/home') return false
  const a = document.activeElement as HTMLElement | null
  if (a && a.id && a.id !== 'app-content') return false
  if (cmd === 'down') firstLoadedHomeCard()?.focus()
  else if (cmd === 'left') openNav()
  else if (cmd === 'up' || cmd === 'right') document.getElementById('hero-play')?.focus()
  else return false
  return true
}

// Top-level entry routes where Back (B) would otherwise dead-end or bounce back into the `/`
// redirect loop: open the exit confirmation modal instead.
export function shouldConfirmExitOnBack(pathname: string, search = ''): boolean {
  if (pathname === '/home' || pathname === '/' || pathname === '/login') return true
  // Initial boot profile picker (`/profiles` with no query) has nowhere meaningful to step back to;
  // in-app switches (`/profiles?pick=1`) and sub-screens (`?new`, `?edit=`, `?pin=`) still use history.back().
  if (pathname === '/profiles' && !search) return true
  return false
}

// Single entry point for ALL input sources (gamepad, keyboard, on-screen test pad).
export function dispatchCommand(cmd: NavCommand) {
  // Keep: e2e/controller.spec.ts counts dispatched commands from this exact log line.
  window.cr?.log(`[cmd] ${cmd} @ ${location.pathname}`)
  // Gamepad D-pad moves focus without a keydown, so players listen for this to keep their controls up.
  window.dispatchEvent(new CustomEvent('cr:command', { detail: cmd }))

  // The Widevine module licence dialog traps ALL input until answered so nothing beneath (NavMenu,
  // player seeks, Search) can fire behind it. Back answers no.
  if (moduleConsentOpen() && !introHandlesSetup()) {
    if (cmd === 'up' || cmd === 'down') {
      if (!scrollRegion(cmd)) moveFocus(cmd)
    } else if (cmd === 'left' || cmd === 'right') {
      moveFocus(cmd)
    } else if (cmd === 'confirm') {
      ;(document.activeElement as HTMLElement | null)?.click()
    } else if (cmd === 'cancel') {
      window.cr?.downloads?.declineModule()
    }
    return
  }

  // The fullscreen trailer traps input: A play/pause, Left/Right (or L1/R1) 10s, B closes, anything else shows the
  // controls. The app keeps focus; the trailer view only draws them (electron/trailerUi.ts).
  if (isTrailerOpen()) {
    if (cmd === 'cancel' || cmd === 'menu') closeTrailerOverlay()
    else {
      const map: Partial<Record<NavCommand, 'toggle' | 'back' | 'forward' | 'captions'>> = {
        confirm: 'toggle',
        left: 'back',
        prev: 'back',
        right: 'forward',
        next: 'forward',
        options: 'captions'
      }
      window.cr?.trailer?.command(map[cmd] ?? 'show')
    }
    return
  }

  // Openings/endings player: the same buttons as the trailer (ThemePlayer.svelte).
  if (isThemePlayerOpen()) {
    if (cmd === 'cancel' || cmd === 'menu') closeThemePlayer()
    else {
      const map: Partial<Record<NavCommand, string>> = { confirm: 'toggle', left: 'back', prev: 'back', right: 'forward', next: 'forward', karaoke: 'karaoke' }
      window.dispatchEvent(new CustomEvent('cr:theme-cmd', { detail: map[cmd] ?? 'show' }))
    }
    return
  }

  // Right-side options drawer traps input: Up/Down navigate actions, A confirms, B/Left steps back or closes, Menu/X closes.
  if (isEpisodeOptionsOpen()) {
    const active = document.activeElement as HTMLElement | null
    const typing = !!active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA')
    if (cmd === 'up' || cmd === 'down') {
      if (!scrollRegion(cmd)) moveFocus(cmd)
    } else if (cmd === 'left' || cmd === 'right') {
      if (typing) return
      if (cmd === 'left') {
        if (!moveFocus('left')) backEpisodeOptions()
      } else {
        moveFocus('right')
      }
    } else if (cmd === 'confirm') {
      active?.click()
    } else if (cmd === 'cancel') {
      if (typing) active?.blur()
      else backEpisodeOptions()
    } else if (cmd === 'menu' || cmd === 'options') {
      closeEpisodeOptions()
    }
    return
  }

  // Watch Together Host Accept/Decline prompt traps input so D-pad can't seek video underneath.
  if (hasPendingJoinRequests()) {
    if (cmd === 'left' || cmd === 'right' || cmd === 'up' || cmd === 'down') moveFocus(cmd)
    else if (cmd === 'confirm') (document.activeElement as HTMLElement | null)?.click()
    return
  }

  // Watch Together "Joining… / Couldn't join" card traps input: A presses its one button, B cancels or closes.
  if (isJoinMomentBlocking()) {
    if (cmd === 'confirm') (document.activeElement as HTMLElement | null)?.click()
    else if (cmd === 'cancel') dismissJoinMoment()
    return
  }

  // Watch Together's first-visit explainer traps input: A presses the selected button, B goes back, Y skips it.
  // The D-pad never turns pages (as on Nintendo's own explainers): Up/Down move between the setup step's
  // stacked buttons, Left/Right between its "Later" pop-up's two buttons. Dispatched to WatchTogetherIntro.
  if (isWtIntroOpen()) {
    if (cmd === 'skipIntro') {
      closeWtIntro()
    } else if (cmd === 'confirm' || cmd === 'right' || cmd === 'left' || cmd === 'cancel' || cmd === 'up' || cmd === 'down') {
      if (document.getElementById('wt-intro')) {
        window.dispatchEvent(new CustomEvent('cr:wt-intro', { detail: cmd }))
      } else if (cmd === 'confirm') {
        stepWtIntro(1)
      } else if (cmd === 'cancel') {
        stepWtIntro(-1)
      }
    }
    return
  }

  // A single-select overlay (language picker) traps input: D-pad moves within its list, A selects,
  // B closes. The page beneath is [inert] so moveFocus only sees the picker's options.
  if (isPickerOpen()) {
    if (cmd === 'up' || cmd === 'down') moveFocus(cmd)
    else if (cmd === 'confirm') (document.activeElement as HTMLElement | null)?.click()
    else if (cmd === 'cancel') closePicker()
    return
  }
  switch (cmd) {
    case 'up':
    case 'down':
      if (homeIntent(cmd)) break
      if (scrollRegion(cmd)) break
      moveFocus(cmd) // overlays trap focus via [inert] on #app-content
      break
    case 'left':
      if (playerSeek(-10)) break
      if (isExitOpen()) {
        moveFocus('left')
        break
      }
      if (isNavOpen()) {
        // inside the open menu, Left only walks back from the footer gear to the profile button;
        // at the left-anchored edge it does nothing (use Back/B to close).
        if ((document.activeElement as HTMLElement | null)?.id === 'nav-settings') moveFocus('left')
        break
      }
      if (homeIntent('left')) break
      if (location.pathname.startsWith('/watch/')) {
        moveFocus('left') // /watch/[id] only — NOT /watchlist — so the menu still opens on the watchlist
        break
      }
      if (moveFocus('left')) break
      // On My Lists' Crunchylists tab the left edge leads back to the Watchlist tab (as L1 does), not the menu.
      if (location.pathname === '/watchlist' && /[?&]tab=lists(&|$)/.test(location.search) && !/[?&]list=/.test(location.search)) {
        window.dispatchEvent(new CustomEvent('cr:lists-tab', { detail: -1 }))
        break
      }
      openNav() // LEFT at the left edge opens the menu
      break
    case 'right':
      if (playerSeek(10)) break
      if (isNavOpen()) {
        // the footer profile button has the settings gear to its right — move to it. Every other item
        // (the full-width rows) has nothing to its right, so Right closes the menu as before.
        if ((document.activeElement as HTMLElement | null)?.id === 'nav-profiles') moveFocus('right')
        else closeNav()
        break
      }
      if (homeIntent('right')) break
      moveFocus('right')
      break
    case 'confirm':
      ;(document.activeElement as HTMLElement | null)?.click()
      break
    case 'cancel':
      if (document.getElementById('pl-menu') || document.getElementById('wt-room-settings') || document.getElementById('wt-code-keyboard')) {
        window.dispatchEvent(new CustomEvent('cr:closemenu')) // close the player's settings panel (or a Watch Together drawer / keyboard) first
        break
      }
      if (isNavOpen()) {
        closeNav()
        break
      }
      if (isExitOpen()) {
        closeExit()
        break
      }
      // Back at a top-level route would otherwise dead-end; confirm exit instead.
      if (shouldConfirmExitOnBack(location.pathname, location.search)) {
        openExit()
      } else {
        // Blur any focused text input cleanly (WITHOUT mutating readOnly while focused, which triggers
        // a fresh TextInputStateChanged in Chromium), hand focus to the non-editable #app-content sink,
        // and yield two frames before history.back() so SteamOS flushes FocusOut cleanly.
        const active = document.activeElement as HTMLElement | null
        if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA')) {
          active.blur()
          document.getElementById('app-content')?.focus({ preventScroll: true })
          window.dispatchEvent(new CustomEvent('cr:osk-dismiss'))
          requestAnimationFrame(() => requestAnimationFrame(() => history.back()))
        } else {
          history.back()
        }
      }
      break
    case 'prev':
      if (playerSkip(-getSkipSeconds())) break // L1/L2 -> rewind by the configured interval
      if (location.pathname === '/home' && !isNavOpen() && !isExitOpen()) {
        if (!isSteamChordActive()) window.dispatchEvent(new CustomEvent('cr:hero-step', { detail: -1 }))
        break
      }
      if (location.pathname === '/watchlist' && !isNavOpen() && !isExitOpen()) {
        if (!isSteamChordActive()) window.dispatchEvent(new CustomEvent('cr:lists-tab', { detail: -1 }))
        break
      }
      if (location.pathname.startsWith('/series/') && !isNavOpen() && !isExitOpen() && !isEpisodeOptionsOpen()) {
        if (!isSteamChordActive()) window.dispatchEvent(new CustomEvent('cr:season-step', { detail: -1 }))
        break
      }
      moveFocus('left')
      break
    case 'next':
      if (playerSkip(getSkipSeconds())) break // R1/R2 -> forward by the configured interval
      if (location.pathname === '/home' && !isNavOpen() && !isExitOpen()) {
        if (!isSteamChordActive()) window.dispatchEvent(new CustomEvent('cr:hero-step', { detail: 1 }))
        break
      }
      if (location.pathname === '/watchlist' && !isNavOpen() && !isExitOpen()) {
        if (!isSteamChordActive()) window.dispatchEvent(new CustomEvent('cr:lists-tab', { detail: 1 }))
        break
      }
      if (location.pathname.startsWith('/series/') && !isNavOpen() && !isExitOpen() && !isEpisodeOptionsOpen()) {
        if (!isSteamChordActive()) window.dispatchEvent(new CustomEvent('cr:season-step', { detail: 1 }))
        break
      }
      moveFocus('right')
      break
    case 'nextEpisode':
    case 'prevEpisode':
      if (location.pathname.startsWith('/watch/') && !isNavOpen() && !isExitOpen() && !isSteamChordActive()) {
        window.dispatchEvent(new CustomEvent('cr:episode-step', { detail: cmd === 'nextEpisode' ? 1 : -1 }))
      }
      break
    case 'options': {
      // X in a player also opens its Audio & Subtitles menu (see ☰ under menu).
      if (location.pathname.startsWith('/watch/')) {
        window.dispatchEvent(new CustomEvent('cr:player-options'))
        break
      }
      const a = document.activeElement as HTMLElement | null
      if (a && a.dataset.episodeOptions !== undefined) {
        window.dispatchEvent(new CustomEvent('cr:episode-options', { detail: { id: a.id } }))
      } else if (a && a.dataset.profileOptions !== undefined) {
        window.dispatchEvent(new CustomEvent('cr:profile-options', { detail: { profileId: a.dataset.profileOptions } }))
      }
      break
    }
    case 'menu': {
      const a = document.activeElement as HTMLElement | null
      if (!isNavOpen() && a && a.dataset.episodeOptions !== undefined) {
        window.dispatchEvent(new CustomEvent('cr:episode-options', { detail: { id: a.id } }))
        break
      }
      if (!isNavOpen() && a && a.dataset.profileOptions !== undefined) {
        window.dispatchEvent(new CustomEvent('cr:profile-options', { detail: { profileId: a.dataset.profileOptions } }))
        break
      }
      // ☰ in a player opens its Audio & Subtitles menu instead of the side menu (☰ again or B closes it).
      if (!isNavOpen() && location.pathname.startsWith('/watch/')) {
        window.dispatchEvent(new CustomEvent('cr:player-options'))
        break
      }
      if (isNavOpen()) closeNav()
      else openNav()
      break
    }
    case 'search':
      // View (⧉) in the player opens the show's series page instead (routes/watch/[id]).
      if (location.pathname.startsWith('/watch/') && !window.dispatchEvent(new CustomEvent('cr:player-series', { cancelable: true }))) break
      window.dispatchEvent(new CustomEvent('cr:search'))
      break
  }
}
