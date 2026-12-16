<script lang="ts">
  import '../app.css'
  import { onMount } from 'svelte'
  import { goto, beforeNavigate } from '$app/navigation'
  import { markNavigation } from '$lib/nav/pageState'
  import { startGamepadPoller } from '$lib/input/poller'
  import { startDragScroll } from '$lib/input/dragScroll'
  import { startSteamChordTracker } from '$lib/input/steamChord'
  import { startOskAvoidance } from '$lib/input/oskAvoidance'
  import { ensureFocus } from '$lib/input/navigate'
  import { dispatchCommand } from '$lib/input/commands'
  import { navOpen, exitOpen } from '$lib/nav/overlays'
  import { picker } from '$lib/ui/picker'
  import { episodeOptions } from '$lib/ui/episodeOptions'
  import { trailerOverlay } from '$lib/ui/trailerOverlay'
  import { loadPrefs } from '$lib/api/prefsStore'
  import { loadCurrentProfile } from '$lib/api/profileStore'
  import { downloads, watchDownloads } from '$lib/downloads/store'
  import NavMenu from '$lib/ui/NavMenu.svelte'
  import ExitConfirm from '$lib/ui/ExitConfirm.svelte'
  import LanguagePicker from '$lib/ui/LanguagePicker.svelte'
  import EpisodeOptionsDrawer from '$lib/ui/EpisodeOptionsDrawer.svelte'
  import TrailerOverlay from '$lib/ui/TrailerOverlay.svelte'
  import ThemePlayer from '$lib/ui/ThemePlayer.svelte'
  import { themePlayer, isThemePlayerOpen } from '$lib/ui/themePlayer'
  import { isWtIntroOpen, introOwnsSetup } from '$lib/watchTogether/intro'
  import UpdateBanner from '$lib/ui/UpdateBanner.svelte'
  import DownloadBanner from '$lib/ui/DownloadBanner.svelte'
  import ModuleConsent from '$lib/ui/ModuleConsent.svelte'
  import JoinMoment from '$lib/watchTogether/JoinMoment.svelte'
  import JoinApprovalPrompt from '$lib/watchTogether/JoinApprovalPrompt.svelte'
  import { joinMoment } from '$lib/watchTogether/joinMoment'
  import { watchTogether } from '$lib/watchTogether/session'

  let { children } = $props()

  beforeNavigate(({ type }) => {
    markNavigation(type)
  })

  onMount(() => {
    watchDownloads() // one subscription to the main process, for as long as the app runs
    // App is up — fade out the static boot splash (in app.html) and drop it.
    const splash = document.getElementById('boot-splash')
    if (splash) {
      splash.style.opacity = '0'
      setTimeout(() => splash.remove(), 450)
    }

    const stop = startGamepadPoller()
    const stopDrag = startDragScroll() // touch/trackpad drag-to-scroll (gamescope delivers touch as a pointer)
    const stopSteam = startSteamChordTracker() // detect held Steam button so its chords don't act in-app
    const stopOsk = startOskAvoidance() // lift lower text inputs above the bottom-docked Steam OSK
    loadPrefs() // current profile's CR prefs -> playback defaults + content-metadata locale (no-op if signed out)
    loadCurrentProfile() // warm current profile + avatar image cache so the sidebar footer renders instantly
    const id = setInterval(ensureFocus, 500)

    const onSearch = () => goto('/search')
    window.addEventListener('cr:search', onSearch)

    // Steam Deck OSK bug: one key press commits a printable char TWICE (a 2nd insertion with no
    // keydown), so typing "i" yields "ii". Drop an identical insert that repeats within 50ms — far
    // faster than a human could re-press the same key, so a real double like "ll" still types.
    let lastInsert = { data: '', el: null as EventTarget | null, t: 0 }
    const onBeforeInput = (e: InputEvent) => {
      if (!e.inputType?.startsWith('insert') || !e.data) return
      const t = performance.now()
      if (e.data === lastInsert.data && e.target === lastInsert.el && t - lastInsert.t < 50) {
        e.preventDefault() // swallow the OSK's duplicate
        window.cr?.log(`[dedup] dropped "${e.data}"`)
        return
      }
      lastInsert = { data: e.data, el: e.target, t }
    }
    window.addEventListener('beforeinput', onBeforeInput, true)

    const onKey = (e: KeyboardEvent) => {
      const a = document.activeElement
      const typing = !!a && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA')
      let cmd: 'up' | 'down' | 'left' | 'right' | 'confirm' | 'cancel' | 'options' | 'karaoke' | 'skipIntro' | null = null
      if (e.key === 'ArrowUp') cmd = 'up'
      else if (e.key === 'ArrowDown') cmd = 'down'
      else if (e.key === 'ArrowLeft') cmd = typing ? null : 'left'
      else if (e.key === 'ArrowRight') cmd = typing ? null : 'right'
      else if (e.key === 'Enter') cmd = typing ? null : 'confirm'
      else if (e.key === 'Backspace' || e.key === 'Escape') cmd = typing ? null : 'cancel'
      else if (e.key === 'ContextMenu' || e.key === 'm' || e.key === 'M') cmd = typing ? null : 'options'
      else if ((e.key === 'y' || e.key === 'Y') && isThemePlayerOpen()) cmd = 'karaoke'
      else if ((e.key === 'y' || e.key === 'Y') && isWtIntroOpen()) cmd = 'skipIntro'
      if (!cmd) return
      e.preventDefault()
      dispatchCommand(cmd)
    }
    window.addEventListener('keydown', onKey)

    return () => {
      stop()
      stopDrag()
      stopSteam()
      stopOsk()
      clearInterval(id)
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('cr:search', onSearch)
      window.removeEventListener('beforeinput', onBeforeInput, true)
    }
  })
</script>

<div id="app-content" tabindex="-1" class="outline-none" inert={$navOpen || $exitOpen || $picker.open || $episodeOptions.open || $trailerOverlay.open || $themePlayer.open || (!!$downloads.consent && !$introOwnsSetup) || (!!$joinMoment && $joinMoment.kind !== 'success') || ($watchTogether.role === 'host' && $watchTogether.pendingRequests.length > 0)}>
  {@render children()}
</div>
<NavMenu />
<ExitConfirm />
<LanguagePicker />
<EpisodeOptionsDrawer />
<TrailerOverlay />
<ThemePlayer />
<UpdateBanner />
<ModuleConsent />
<DownloadBanner />
<JoinMoment />
<JoinApprovalPrompt />
