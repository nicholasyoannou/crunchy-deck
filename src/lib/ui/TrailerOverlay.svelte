<script lang="ts">
  import { fade } from 'svelte/transition'
  import { get } from 'svelte/store'
  import { trailerOverlay, closeTrailerOverlay } from './trailerOverlay'
  import {
    attachPlayer,
    isRoomControlsLocked,
    notifyControlsLocked,
    notifyLocalPause,
    notifyLocalPlay,
    notifyLocalSeek,
    notifyPlayerReady,
    shouldAutoplayExtra,
    watchTogether
  } from '$lib/watchTogether/session'
  import { extraMediaId, type ExtraMedia } from '$lib/watchTogether/syncEngine'

  // In the app the trailer is a sealed fullscreen view over this backdrop, with our controls drawn inside it
  // (electron/main.ts, trailerUi.ts); the controller stays with the app (commands.ts). Outside Electron, a plain embed.
  const hasNativeView = typeof window !== 'undefined' && !!window.cr?.trailer?.open

  type TrailerApi = NonNullable<NonNullable<typeof window.cr>['trailer']>

  // Watch Together: the trailer is the room's player while open. Local user play/pause/seek events arrive
  // directly from trailerUi.ts over IPC (zero polling guesswork); a passive 1s state refresh keeps clock drift tight.
  function followRoom(api: TrailerApi, extra: ExtraMedia, initialAutoplay: boolean): () => void {
    const id = extraMediaId(extra)
    let snap = { t: 0, dur: 0, paused: !initialAutoplay, ended: false, ready: false }
    let snapAt = Date.now()
    let disposed = false

    const projectedTime = () => {
      if (snap.paused || snap.ended || !snap.ready) return snap.t
      const t = snap.t + (Date.now() - snapAt) / 1000
      return snap.dur > 0 ? Math.min(snap.dur, t) : t
    }

    const detach = attachPlayer({
      episodeId: id,
      extra,
      seriesId: null,
      title: extra.title,
      seriesTitle: '',
      seasonNumber: null,
      episodeNumber: null,
      canShareVideo: false,
      getVideo: () => null,
      getPlayback: () => ({
        currentTime: projectedTime(),
        duration: snap.dur,
        paused: snap.paused,
        ended: snap.ended,
        playbackRate: 1
      }),
      applySync: ({ play, seekTo, forceSeek }) => {
        if (disposed) return
        const cur = projectedTime()
        // YouTube can't smoothly micro-nudge playbackRate: honor explicit seeks and clear drift (>= 0.75s).
        const seek =
          seekTo !== undefined && (forceSeek || play === false || Math.abs(seekTo - cur) >= 0.75) ? seekTo : undefined
        if (seek === undefined && play === undefined) return
        // Update snapshot immediately so a host applying a guest control broadcasts the target state right away.
        snap = {
          ...snap,
          t: seek ?? cur,
          paused: play === undefined ? snap.paused : !play,
          ended: play === true ? false : snap.ended
        }
        snapAt = Date.now()
        api.sync({ play, seekTo: seek })
      }
    })

    const offEvent = api.onEvent((ev) => {
      if (disposed) return
      const now = Date.now()
      if (ev.type === 'ready') {
        snap = { t: ev.t, dur: ev.dur, paused: ev.paused, ended: ev.ended, ready: true }
        snapAt = now
        notifyPlayerReady(id)
      } else if (ev.type === 'play') {
        snap = { ...snap, t: ev.t, dur: ev.dur || snap.dur, paused: false, ended: false, ready: true }
        snapAt = now
        notifyLocalPlay(id)
      } else if (ev.type === 'pause') {
        snap = { ...snap, t: ev.t, dur: ev.dur || snap.dur, paused: true, ready: true }
        snapAt = now
        notifyLocalPause(id)
      } else if (ev.type === 'seek') {
        snap = { ...snap, t: ev.t, dur: ev.dur || snap.dur, paused: ev.paused, ended: false, ready: true }
        snapAt = now
        notifyLocalSeek(ev.t, true, id)
      } else if (ev.type === 'ended') {
        snap = { ...snap, t: ev.t, dur: ev.dur || snap.dur, paused: true, ended: true, ready: true }
        snapAt = now
        if (get(watchTogether).role === 'host') notifyLocalPause(id)
      } else if (ev.type === 'blocked') {
        notifyControlsLocked()
      }
    })

    const unsubWt = watchTogether.subscribe(() => {
      if (!disposed) api.setLocked(isRoomControlsLocked(id))
    })

    let busy = false
    const poll = setInterval(async () => {
      if (disposed || busy || !get(watchTogether).active) return
      busy = true
      const st = await api.state().catch(() => null)
      busy = false
      if (disposed || !st || !st.ready) return
      snap = st
      snapAt = Date.now()
    }, 1000)

    return () => {
      disposed = true
      clearInterval(poll)
      unsubWt()
      offEvent()
      api.setLocked(false)
      detach()
    }
  }

  $effect(() => {
    const { open, videoId, title, channel } = $trailerOverlay
    const api = typeof window !== 'undefined' ? window.cr?.trailer : undefined
    if (!open || !videoId || !api) return
    let active = true
    const extra: ExtraMedia = { kind: 'trailer', videoId, title, channel }
    const autoplay = shouldAutoplayExtra(extraMediaId(extra))
    const offClosed = api.onClosed(() => {
      if (active) closeTrailerOverlay()
    })
    void api.open(videoId, title, channel, { autoplay })
    const leaveRoom = followRoom(api, extra, autoplay)
    return () => {
      active = false
      leaveRoom()
      offClosed()
      api.close()
    }
  })
</script>

{#if $trailerOverlay.open && $trailerOverlay.videoId}
  <div id="trailer-overlay" class="fixed inset-0 z-[70] grid place-items-center bg-black" transition:fade={{ duration: 150 }}>
    {#if hasNativeView}
      <div class="h-8 w-8 animate-spin rounded-full border-2 border-white/20 border-t-brand"></div>
    {:else}
      <iframe
        title={`${$trailerOverlay.title} trailer`}
        src={`https://www.youtube-nocookie.com/embed/${encodeURIComponent($trailerOverlay.videoId)}?autoplay=1&rel=0&playsinline=1`}
        class="h-full w-full border-0"
        allow="autoplay; encrypted-media"
        referrerpolicy="strict-origin-when-cross-origin"
      ></iframe>
    {/if}
  </div>
{/if}
