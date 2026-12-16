<script lang="ts">
  import { fade } from 'svelte/transition'
  import { untrack } from 'svelte'
  import { themePlayer } from './themePlayer'
  import ButtonGlyph from './ButtonGlyph.svelte'
  import {
    watchTogether,
    attachPlayer,
    isRoomControlsLocked,
    notifyControlsLocked,
    notifyLocalPlay,
    notifyLocalPause,
    notifyLocalSeek,
    notifyPlayerReady,
    shouldAutoplayExtra
  } from '$lib/watchTogether/session'
  import { extraMediaId, type ExtraMedia } from '$lib/watchTogether/syncEngine'

  // Same look and buttons as the trailer player (electron/trailerUi.ts): A play/pause, Left/Right 10s, B close;
  // Y swaps to the karaoke version (kara.moe) and back, carrying on from the same point.
  // Scrubbing is debounced and transient HTTP 503 rate-limit errors (v.animethemes.moe nginx limit_req) auto-retry
  // at the user's target timestamp instead of locking onto an error screen.
  const RETRY_DELAYS = [2500, 5500, 6500]

  let video: HTMLVideoElement | undefined = $state()
  let time = $state(0)
  let duration = $state(0)
  let bufferedEnd = $state(0)
  let paused = $state(true)
  let ended = $state(false)
  let buffering = $state(true)
  let shown = $state(true)
  let failed = $state(false)
  let retrying = $state(false)
  let retryCount = $state(0)
  let retryKey = $state(0)
  // The open song's file, kept through the close fade: blanking it there made the fading <video> raise an error that
  // could land on the next song's player.
  let src = $state('')
  let sing = $state(false) // playing the karaoke version
  let scrubTarget: number | null = $state(null)
  let lastSeekTarget: number | null = null
  let resumeAt = 0 // where to pick up after swapping versions or recovering from a 503
  let resumePlaying = $state(true)
  let initialPlayNotified = false
  let pendingSync: { play?: boolean; seekTo?: number; playbackRate?: number } | null = null
  let hideTimer: ReturnType<typeof setTimeout> | undefined
  let scrubTimer: ReturnType<typeof setTimeout> | undefined
  let retryTimer: ReturnType<typeof setTimeout> | undefined

  function currentExtraId(): string {
    return src ? `theme:${src}` : ''
  }

  function applySyncToVideo(v: HTMLVideoElement | undefined, opts: { play?: boolean; seekTo?: number; playbackRate?: number }) {
    if (!v || v.readyState < 1) {
      pendingSync = {
        play: opts.play !== undefined ? opts.play : pendingSync?.play,
        seekTo: opts.seekTo !== undefined ? opts.seekTo : pendingSync?.seekTo,
        playbackRate: opts.playbackRate !== undefined ? opts.playbackRate : pendingSync?.playbackRate
      }
      if (opts.play === false) {
        resumePlaying = false
        v?.pause()
      } else if (opts.play === true) {
        resumePlaying = true
      }
      return
    }
    if (opts.seekTo !== undefined) {
      clearTimeout(scrubTimer)
      scrubTimer = undefined
      scrubTarget = null
      const clamped = v.duration > 0 ? Math.max(0, Math.min(v.duration, opts.seekTo)) : Math.max(0, opts.seekTo)
      lastSeekTarget = clamped
      v.currentTime = clamped
      time = clamped
    }
    if (opts.playbackRate !== undefined && Math.abs((v.playbackRate || 1) - opts.playbackRate) > 0.004) {
      v.playbackRate = opts.playbackRate
    }
    if (opts.play === true) {
      resumePlaying = true
      void v.play().catch(() => {})
    } else if (opts.play === false) {
      resumePlaying = false
      v.pause()
    }
  }

  const shownTime = $derived(scrubTarget ?? time)
  const progressPct = $derived(duration > 0 ? Math.max(0, Math.min(100, (shownTime / duration) * 100)) : 0)
  const bufferedPct = $derived(duration > 0 ? Math.max(0, Math.min(100, (bufferedEnd / duration) * 100)) : 0)

  const fmt = (s: number) => {
    const t = Math.max(0, Math.floor(s || 0))
    return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`
  }

  function show() {
    shown = true
    clearTimeout(hideTimer)
    hideTimer = setTimeout(() => {
      if (video && !video.paused && scrubTarget === null) shown = false
    }, 3000)
  }

  function isBufferedAt(v: HTMLVideoElement, sec: number): boolean {
    try {
      for (let i = 0; i < v.buffered.length; i++) {
        if (sec >= v.buffered.start(i) && sec <= v.buffered.end(i) - 0.25) return true
      }
    } catch {
      /* ignore */
    }
    return false
  }

  function updateBuffered(v: HTMLVideoElement) {
    try {
      if (v.buffered.length > 0) {
        bufferedEnd = v.buffered.end(v.buffered.length - 1)
      }
    } catch {
      /* ignore */
    }
  }

  function commitScrub() {
    clearTimeout(scrubTimer)
    scrubTimer = undefined
    const target = scrubTarget
    scrubTarget = null
    if (target === null || !video) return
    lastSeekTarget = target
    buffering = !isBufferedAt(video, target)
    video.currentTime = target
    notifyLocalSeek(target, false, currentExtraId())
  }

  function triggerRetryNow() {
    clearTimeout(retryTimer)
    retryTimer = undefined
    clearTimeout(scrubTimer)
    scrubTimer = undefined
    resumeAt = scrubTarget ?? lastSeekTarget ?? time
    scrubTarget = null
    failed = false
    retrying = false
    retryCount = 0
    buffering = true
    retryKey += 1
  }

  function handleVideoError() {
    if (!$themePlayer.open) return
    clearTimeout(retryTimer)
    const target = scrubTarget ?? lastSeekTarget ?? time
    if (retryCount < RETRY_DELAYS.length) {
      const delay = RETRY_DELAYS[retryCount]
      resumeAt = target
      scrubTarget = null
      clearTimeout(scrubTimer)
      scrubTimer = undefined
      retrying = true
      buffering = true
      failed = false
      retryTimer = setTimeout(() => {
        if (!$themePlayer.open) return
        retryCount += 1
        retryKey += 1
      }, delay)
      return
    }
    retrying = false
    buffering = false
    failed = true
  }

  $effect(() => {
    if (!$themePlayer.open) return
    // Each song starts fresh: nothing (position, paused/ended, error) carries over from the last one.
    src = $themePlayer.src
    sing = false
    resumeAt = 0
    resumePlaying = shouldAutoplayExtra(src ? `theme:${src}` : '')
    initialPlayNotified = false
    pendingSync = null
    lastSeekTarget = null
    scrubTarget = null
    time = duration = bufferedEnd = 0
    paused = true
    ended = failed = retrying = false
    buffering = true
    retryCount = 0
    untrack(() => (retryKey += 1)) // a fresh <video>; untracked, or every Y swap and 503 retry would re-run this reset
    show()
    const onCmd = (e: Event) => {
      const cmd = (e as CustomEvent<string>).detail
      const v = video
      const extraId = currentExtraId()
      if ((cmd === 'toggle' || cmd === 'back' || cmd === 'forward') && extraId && isRoomControlsLocked(extraId)) {
        notifyControlsLocked()
        show()
        return
      }
      if (cmd === 'toggle') {
        if (failed) {
          triggerRetryNow()
        } else if (v) {
          if (scrubTarget !== null) commitScrub()
          const willPlay = v.paused || v.ended
          if (v.ended) v.currentTime = 0
          if (willPlay) {
            resumePlaying = true
            void v.play().catch(() => {})
            notifyLocalPlay(extraId)
          } else {
            resumePlaying = false
            v.pause()
            notifyLocalPause(extraId)
          }
        }
      }
      if (v && (cmd === 'back' || cmd === 'forward')) {
        const dur = v.duration || duration
        const base = scrubTarget ?? v.currentTime
        const maxT = dur > 1 ? dur - 1 : Math.max(0, dur - 0.25)
        const next = cmd === 'back' ? Math.max(0, base - 10) : dur > 0 ? Math.min(maxT, base + 10) : base + 10
        // If already in Chromium's local buffer and not mid-scrub, seek immediately with zero HTTP requests;
        // otherwise debounce 350ms so rapid presses collapse into one Range request (avoids nginx 503).
        if (scrubTarget === null && isBufferedAt(v, next)) {
          lastSeekTarget = next
          v.currentTime = next
          time = next
          notifyLocalSeek(next, false, extraId)
        } else {
          scrubTarget = next
          clearTimeout(scrubTimer)
          scrubTimer = setTimeout(commitScrub, 350)
        }
      }
      if (cmd === 'karaoke' && $themePlayer.karaoke) {
        clearTimeout(scrubTimer)
        clearTimeout(retryTimer)
        resumeAt = scrubTarget ?? v?.currentTime ?? 0
        resumePlaying = v ? !v.paused && !v.ended : true
        initialPlayNotified = false
        pendingSync = null
        scrubTarget = null
        lastSeekTarget = null
        sing = !sing
        src = sing ? $themePlayer.karaoke : $themePlayer.src
        failed = retrying = false
        buffering = true
        retryCount = 0
        retryKey += 1
      }
      show()
    }
    window.addEventListener('cr:theme-cmd', onCmd)
    return () => {
      window.removeEventListener('cr:theme-cmd', onCmd)
      clearTimeout(hideTimer)
      clearTimeout(scrubTimer)
      clearTimeout(retryTimer)
      video?.pause() // silent while it fades out
    }
  })

  // Watch Together: the open song is what the room watches. Guests open it with the host, and play/pause/seek
  // follow whoever presses them (only the host in host-only rooms). Y's karaoke swap is a new song for the room.
  $effect(() => {
    if (!$themePlayer.open || !src) return
    const extra: ExtraMedia = { kind: 'theme', src, eyebrow: $themePlayer.eyebrow, title: $themePlayer.title, subtitle: $themePlayer.subtitle }
    return attachPlayer({
      episodeId: extraMediaId(extra),
      extra,
      seriesId: null,
      title: [extra.eyebrow, extra.title].filter(Boolean).join(' · '),
      seriesTitle: '',
      seasonNumber: null,
      episodeNumber: null,
      canShareVideo: false,
      getSeekState: () =>
        scrubTarget !== null
          ? { target: scrubTarget, reloading: false }
          : resumeAt > 0
            ? { target: resumeAt, reloading: true }
            : null,
      getVideo: () => video ?? null,
      applySync: (opts) => applySyncToVideo(video, opts)
    })
  })
</script>

{#if $themePlayer.open}
  <div id="theme-player" class="fixed inset-0 z-[70] bg-black" transition:fade={{ duration: 150 }}>
    {#key retryKey}
      <!-- svelte-ignore a11y_media_has_caption -->
      <video
        bind:this={video}
        {src}
        autoplay={resumePlaying}
        playsinline
        preload="auto"
        ontimeupdate={(e) => {
          time = e.currentTarget.currentTime
          updateBuffered(e.currentTarget)
        }}
        onprogress={(e) => updateBuffered(e.currentTarget)}
        ondurationchange={(e) => (duration = e.currentTarget.duration)}
        onloadedmetadata={(e) => {
          const v = e.currentTarget
          duration = v.duration || duration
          if (pendingSync) {
            const queued = pendingSync
            pendingSync = null
            resumeAt = 0
            applySyncToVideo(v, queued)
          } else if (resumeAt > 0 && v.duration > 1) {
            const target = Math.min(resumeAt, v.duration - 1)
            resumeAt = 0
            v.currentTime = target
            time = target
            if (!resumePlaying) v.pause()
          } else {
            resumeAt = 0
            if (!resumePlaying) v.pause()
          }
          const extraId = currentExtraId()
          if (extraId) notifyPlayerReady(extraId)
        }}
        onwaiting={() => (buffering = true)}
        onseeking={() => {
          if (video && !isBufferedAt(video, video.currentTime)) buffering = true
        }}
        onseeked={() => (buffering = false)}
        oncanplay={() => {
          buffering = false
          retrying = false
        }}
        onplaying={() => {
          paused = ended = buffering = retrying = failed = false
          retryCount = 0
          lastSeekTarget = null
          if (!initialPlayNotified && $watchTogether.active && $watchTogether.role === 'host') {
            initialPlayNotified = true
            notifyLocalPlay(currentExtraId())
          }
        }}
        onplay={() => {
          paused = ended = false
        }}
        onpause={() => {
          paused = true
        }}
        onended={() => {
          ended = true
          paused = true
          buffering = false
          if ($watchTogether.active && $watchTogether.role === 'host') {
            notifyLocalPause(currentExtraId())
          }
        }}
        onerror={handleVideoError}
        onclick={() => window.dispatchEvent(new CustomEvent('cr:theme-cmd', { detail: 'toggle' }))}
        class="h-full w-full object-contain"
      ></video>
    {/key}

    {#if buffering && !failed && scrubTarget === null}
      <div class="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-3">
        <div class="h-10 w-10 animate-spin rounded-full border-[3px] border-white/20 border-t-brand"></div>
        {#if retrying}
          <span class="rounded-full bg-black/75 px-3 py-1 text-xs font-semibold text-white/80">
            Waiting for {sing ? 'kara.moe' : 'AnimeThemes'}…
          </span>
        {/if}
      </div>
    {/if}

    {#if failed}
      <div class="absolute inset-0 grid place-items-center text-center">
        <div>
          <p class="mb-1 font-bold text-white">This video couldn't be played</p>
          <p class="text-sm text-white/55">{sing ? 'kara.moe' : 'AnimeThemes'} may be rate-limiting or unreachable. Press A to retry.</p>
        </div>
      </div>
    {/if}

    {#if $watchTogether.active && $watchTogether.toast}
      <div class="pointer-events-none absolute right-8 top-7 z-10 rounded-full bg-black/80 px-4 py-1.5 text-xs font-semibold text-white ring-1 ring-white/15">
        {$watchTogether.toast.text}
      </div>
    {/if}

    <div
      class="pointer-events-none absolute inset-0 flex flex-col justify-between transition-opacity duration-300 {shown ||
      paused ||
      failed ||
      scrubTarget !== null
        ? 'opacity-100'
        : 'opacity-0'}"
    >
      <div class="bg-gradient-to-b from-black/80 to-transparent px-10 pb-16 pt-7">
        <div class="flex items-center gap-2 text-xs font-extrabold uppercase tracking-[0.1em] text-brand">
          {$themePlayer.eyebrow}
          {#if sing}<span id="theme-karaoke-badge" class="rounded bg-brand px-1.5 py-px text-[10px] text-black">Karaoke</span>{/if}
        </div>
        <div class="mt-1 text-2xl font-extrabold text-white">{$themePlayer.title}</div>
        {#if $themePlayer.subtitle}<div class="mt-0.5 text-sm font-semibold text-white/65">{$themePlayer.subtitle}</div>{/if}
      </div>
      <div class="bg-gradient-to-t from-black/85 to-transparent px-10 pb-7 pt-16">
        <div class="flex items-center gap-4">
          <span class="w-6 text-center text-xl text-white">{paused || ended ? '▶' : '❚❚'}</span>
          <div class="relative flex-1 overflow-hidden rounded-full bg-white/25 transition-all {scrubTarget !== null ? 'h-2.5' : 'h-1.5'}">
            <div class="absolute inset-y-0 left-0 bg-white/30" style="width:{bufferedPct}%"></div>
            <div class="absolute inset-y-0 left-0 bg-brand" style="width:{progressPct}%"></div>
          </div>
          <span class="font-mono text-sm font-semibold text-white/80">{fmt(shownTime)} / {fmt(duration)}</span>
        </div>
        <div class="mt-3.5 flex items-center gap-6 text-sm font-semibold text-white/70">
          <span class="inline-flex items-center gap-2"
            ><ButtonGlyph button="a" size="xs" />{failed ? 'Retry' : ended ? 'Replay' : paused ? 'Play' : 'Pause'}</span
          >
          <span>◀ ▶ 10s</span>
          {#if $themePlayer.karaoke}
            <span class="inline-flex items-center gap-2"><ButtonGlyph button="y" size="xs" />{sing ? 'Original' : 'Karaoke'}</span>
          {/if}
          <span class="inline-flex items-center gap-2"><ButtonGlyph button="b" size="xs" />Close</span>
        </div>
      </div>
    </div>
  </div>
{/if}
