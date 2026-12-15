<script lang="ts">
  import { onDestroy, onMount } from 'svelte'
  import { goto } from '$app/navigation'
  import {
    watchTogether,
    computeGuestLanStreamSync,
    getProjectedHostPosition,
    leaveParty,
    requestLanVideoStream,
    sendRemoteControl,
    switchGuestToSyncMode,
    setRoomAudioSync,
    nudgeRoomAudioOffset
  } from '$lib/watchTogether/session'
  import { LiveMsePlayer } from '$lib/watchTogether/liveMse'

  let video: HTMLVideoElement | undefined = $state()
  let bar: HTMLElement | undefined = $state()
  let localMuted = $state(false)
  let overlay = $state(true)
  let overlayTimer: ReturnType<typeof setTimeout> | null = null

  const liveMse = new LiveMsePlayer()
  let attachedStreamKey = ''
  let lanMediaReady = $state(false)
  let localCur = $state(0)
  let localDur = $state(0)
  let localBuffered = $state(0)
  let projectedPos = $state(0)

  let scrubbing = $state(false)
  let scrubTime = $state(0)
  let seekTimer: ReturnType<typeof setTimeout> | null = null
  let suppressClick = false
  let rateNudging = false
  let rateCooldownUntil = 0
  let driftHistory: number[] = []
  let guestFrame: { mediaTime: number; displayWallMs: number } | null = null
  let guestFrameRvfcId = 0
  let initialSnapPending = false
  let lastPbSeq = -1
  let lastPbPlaying = false
  let syncDiagLogged = false

  function startGuestFrameTracker(v: HTMLVideoElement) {
    if (typeof (v as any).requestVideoFrameCallback !== 'function') return
    if (guestFrameRvfcId && typeof (v as any).cancelVideoFrameCallback === 'function') {
      try {
        ;(v as any).cancelVideoFrameCallback(guestFrameRvfcId)
      } catch {
        /* ignore */
      }
      guestFrameRvfcId = 0
    }
    const onFrame = (now: number, meta: { mediaTime: number; expectedDisplayTime: number }) => {
      if (video !== v) return
      if (Number.isFinite(meta.mediaTime) && Number.isFinite(meta.expectedDisplayTime)) {
        guestFrame = {
          mediaTime: meta.mediaTime,
          displayWallMs: Date.now() + (meta.expectedDisplayTime - now)
        }
        if (initialSnapPending && lanMediaReady) {
          initialSnapPending = false
          applyLanClockSync(true)
        }
      }
      try {
        guestFrameRvfcId = (v as any).requestVideoFrameCallback(onFrame)
      } catch {
        guestFrameRvfcId = 0
      }
    }
    try {
      guestFrameRvfcId = (v as any).requestVideoFrameCallback(onFrame)
    } catch {
      guestFrameRvfcId = 0
    }
  }

  function medianOf(values: number[]): number {
    if (!values.length) return 0
    const sorted = [...values].sort((a, b) => a - b)
    return sorted[Math.floor(sorted.length / 2)]
  }

  function setGuestPlaybackRate(v: HTMLVideoElement, rate: number) {
    const isNormal = Math.abs(rate - 1) <= 0.005
    // Disable WSOLA pitch-preserving filter during tiny ±1.5% catch-up nudges so audio uses
    // smooth linear resampling with zero metallic frizz; restore preservesPitch at 1.00x.
    if ('preservesPitch' in v) {
      ;(v as any).preservesPitch = isNormal
    }
    if (Math.abs((v.playbackRate || 1) - rate) > 0.004) {
      v.playbackRate = rate
    }
  }

  const isDirectHttp = $derived(!!$watchTogether.lanStream)
  const hasMedia = $derived(($watchTogether.lanStream && lanMediaReady) || !!$watchTogether.remoteStream)
  const locked = $derived($watchTogether.hostOnly)
  const dur = $derived($watchTogether.playback?.duration || $watchTogether.lanStream?.durationSecs || localDur || 0)
  const shownTime = $derived(scrubbing ? scrubTime : isDirectHttp && lanMediaReady ? localCur : projectedPos)
  const progressPct = $derived(dur > 0 ? Math.max(0, Math.min(100, (shownTime / dur) * 100)) : 0)
  const bufferedPct = $derived(dur > 0 && isDirectHttp ? Math.max(0, Math.min(100, (localBuffered / dur) * 100)) : 0)

  function showOverlay() {
    overlay = true
    if (overlayTimer) clearTimeout(overlayTimer)
    overlayTimer = setTimeout(() => (overlay = false), 3500)
  }

  function applyLanClockSync(allowFineSnap = false) {
    if (!video || !$watchTogether.lanStream || !lanMediaReady) return
    const pb = $watchTogether.playback
    const action = computeGuestLanStreamSync(video, guestFrame)
    if (!action) return
    if (!syncDiagLogged && guestFrame) {
      syncDiagLogged = true
      window.cr?.log(`[wt] LAN sync locked drift=${Math.round(action.driftSec * 1000)}ms (fineSnap=${allowFineSnap})`)
    }

    const isFreshTransition =
      !!pb && (pb.seq !== lastPbSeq && (!!pb.forceSeek || (pb.playing && !lastPbPlaying)))
    if (pb) {
      lastPbSeq = pb.seq
      lastPbPlaying = pb.playing
    }

    // One-shot frame-accurate snap right at playback start or host seek/unpause (locks within ~25ms).
    const shouldFineSnap = (allowFineSnap || isFreshTransition) && Math.abs(action.driftSec) >= 0.04
    const seekTarget = action.seekTo !== undefined ? action.seekTo : shouldFineSnap ? action.expectedPosition : undefined

    if (seekTarget !== undefined) {
      if (liveMse.isBuffered(seekTarget)) {
        video.currentTime = seekTarget
        driftHistory = []
        rateNudging = false
        rateCooldownUntil = Date.now() + 2500
        setGuestPlaybackRate(video, 1)
      } else if (video.buffered.length > 0) {
        const bStart = video.buffered.start(0)
        const bEnd = video.buffered.end(video.buffered.length - 1)
        if ((allowFineSnap || isFreshTransition) && seekTarget >= bStart && seekTarget <= bEnd) {
          video.currentTime = seekTarget
          driftHistory = []
          rateNudging = false
          rateCooldownUntil = Date.now() + 2500
          setGuestPlaybackRate(video, 1)
        } else if (action.seekTo !== undefined && action.seekTo < bStart - 3) {
          // Host seeked behind our trimmed buffer window — request fresh encrypted stream slice.
          requestLanVideoStream(true)
          return
        }
      }
    }

    let rate = 1
    if (action.play !== false && seekTarget === undefined && pb?.playing) {
      driftHistory.push(action.driftSec)
      if (driftHistory.length > 5) driftHistory.shift()
      const medDrift = medianOf(driftHistory)
      const absMed = Math.abs(medDrift)
      const now = Date.now()
      // Stay locked at bit-exact 1.00x unless 5-sample median drift exceeds 70ms, then gently pull
      // back inside 20ms at ±1.5% linear resample (zero WSOLA frizz) and cool down for 5s.
      if (rateNudging) {
        if (absMed <= 0.02) {
          rateNudging = false
          rateCooldownUntil = now + 5000
          driftHistory = []
        } else {
          rate = medDrift > 0 ? 1.015 : 0.985
        }
      } else if (driftHistory.length >= 3 && absMed >= 0.07 && now >= rateCooldownUntil) {
        rateNudging = true
        rate = medDrift > 0 ? 1.015 : 0.985
      }
    } else {
      rateNudging = false
      if (!pb?.playing) driftHistory = []
    }
    setGuestPlaybackRate(video, rate)
    if (action.play === true && video.paused) {
      void video.play().catch(() => {})
    } else if (action.play === false && !video.paused) {
      video.pause()
    }
  }

  $effect(() => {
    if (!$watchTogether.active) {
      void goto('/watch-together', { replaceState: true })
    }
  })

  // Direct single-encode LAN HTTP playback (fMP4 MSE for online, native Range MP4 for offline).
  $effect(() => {
    const ls = $watchTogether.lanStream
    const v = video
    if (!v) return
    if (!ls) {
      if (attachedStreamKey) {
        attachedStreamKey = ''
        lanMediaReady = false
        liveMse.stop()
        v.removeAttribute('src')
      }
      return
    }
    const key = `${ls.kind}:${ls.sessionId}:${ls.url}`
    if (key === attachedStreamKey) return
    attachedStreamKey = key
    lanMediaReady = false
    localBuffered = 0
    liveMse.stop()
    v.srcObject = null
    v.muted = localMuted
    v.volume = 1

    const targetStart = Math.max(ls.baseSecs, getProjectedHostPosition($watchTogether.playback))
    const autoplay = $watchTogether.playback?.playing !== false

    // Both online live and offline cached LAN streams arrive as CDVS AES-256-GCM encrypted fMP4
    // chunks decrypted strictly in memory via hardware WebCrypto (zero clear MP4 on Wi-Fi).
    void liveMse
      .startFromUrl(v, {
        streamUrl: ls.url,
        streamKey: ls.streamKey,
        headers: { 'X-Crunchy-WT': '1' },
        baseSecs: ls.baseSecs,
        durationSecs: ls.durationSecs,
        startSecs: targetStart,
        autoplay
      })
      .then(() => {
        if (attachedStreamKey !== key) return
        lanMediaReady = true
        driftHistory = []
        rateNudging = false
        guestFrame = null
        initialSnapPending = true
        syncDiagLogged = false
        localCur = v.currentTime || targetStart
        localDur = ls.durationSecs || v.duration || 0
        startGuestFrameTracker(v)
        applyLanClockSync(true)
      })
      .catch((err) => {
        if (attachedStreamKey !== key) return
        const msg = String(err?.message ?? err)
        if (!/Superseded|Aborted/i.test(msg)) {
          window.cr?.log(`[wt] guest encrypted LAN MSE error: ${msg}`)
        }
      })
  })

  // WebRTC fallback playback (used only when LAN HTTP fan-out is unavailable).
  $effect(() => {
    const stream = $watchTogether.remoteStream
    if (video && stream && !$watchTogether.lanStream) {
      if (video.srcObject !== stream) {
        video.srcObject = stream
      }
      video.muted = localMuted
      video.volume = 1
      if (video.paused) {
        void video.play().catch((err) => {
          if (err?.name !== 'AbortError') {
            window.cr?.log(`[wt] guest video.play() rejected: ${String(err)}`)
          }
        })
      }
    }
  })

  // Re-sync whenever host broadcasts a new playback state (play/pause/seek/heartbeat).
  $effect(() => {
    const pb = $watchTogether.playback
    if (pb) {
      projectedPos = getProjectedHostPosition(pb)
      if (isDirectHttp && lanMediaReady) applyLanClockSync(false)
    }
  })

  function toggleMute() {
    localMuted = !localMuted
    if (video) video.muted = localMuted
    showOverlay()
  }

  function skipBy(delta: number) {
    showOverlay()
    if (locked) {
      sendRemoteControl('seek', 0)
      return
    }
    const base = scrubbing ? scrubTime : shownTime
    const next = Math.max(0, dur > 0 ? Math.min(dur, base + delta) : base + delta)
    scrubbing = true
    scrubTime = next
    if (seekTimer) clearTimeout(seekTimer)
    seekTimer = setTimeout(() => {
      scrubbing = false
      sendRemoteControl('seek', scrubTime)
    }, 240)
  }

  function barTime(e: PointerEvent): number {
    if (!bar || !dur) return 0
    const r = bar.getBoundingClientRect()
    return Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * dur
  }

  function onBarDown(e: PointerEvent) {
    showOverlay()
    if (!dur) return
    if (locked) {
      sendRemoteControl('seek', 0)
      return
    }
    bar?.setPointerCapture(e.pointerId)
    scrubbing = true
    scrubTime = barTime(e)
  }

  function onBarMove(e: PointerEvent) {
    if (!scrubbing) return
    scrubTime = barTime(e)
    showOverlay()
  }

  function onBarUp() {
    if (!scrubbing) return
    scrubbing = false
    sendRemoteControl('seek', scrubTime)
    suppressClick = true
    setTimeout(() => (suppressClick = false), 60)
  }

  function onBarClick() {
    if (suppressClick) return
    togglePlay()
  }

  onMount(() => {
    if (!$watchTogether.active) {
      void goto('/watch-together', { replaceState: true })
      return
    }
    if (!$watchTogether.lanStream && !$watchTogether.remoteStream && $watchTogether.lanConnected) {
      requestLanVideoStream()
    }
    showOverlay()
    requestAnimationFrame(() => document.getElementById('wt-stream-toggle')?.focus())

    const syncTick = setInterval(() => {
      projectedPos = getProjectedHostPosition($watchTogether.playback)
      if (isDirectHttp && lanMediaReady) applyLanClockSync(false)
    }, 400)

    const onSeek = (e: Event) => {
      const delta = (e as CustomEvent<number>).detail
      skipBy(delta)
    }
    window.addEventListener('cr:seek', onSeek)
    return () => {
      clearInterval(syncTick)
      window.removeEventListener('cr:seek', onSeek)
      if (overlayTimer) clearTimeout(overlayTimer)
      if (seekTimer) clearTimeout(seekTimer)
    }
  })

  onDestroy(() => {
    if (video && guestFrameRvfcId && typeof (video as any).cancelVideoFrameCallback === 'function') {
      try {
        ;(video as any).cancelVideoFrameCallback(guestFrameRvfcId)
      } catch {
        /* ignore */
      }
    }
    guestFrameRvfcId = 0
    guestFrame = null
    liveMse.stop()
  })

  function togglePlay() {
    showOverlay()
    sendRemoteControl($watchTogether.playback?.playing ? 'pause' : 'play')
  }

  function fmt(t: number): string {
    if (!t || !isFinite(t)) return '0:00'
    const h = Math.floor(t / 3600)
    const m = Math.floor((t % 3600) / 60)
    const s = Math.floor(t % 60)
    return h > 0
      ? `${h}:${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`
      : `${m}:${s.toString().padStart(2, '0')}`
  }
</script>

<!-- svelte-ignore a11y_click_events_have_key_events -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="relative h-screen w-screen overflow-hidden bg-black" onclick={showOverlay} onpointermove={showOverlay}>
  <!-- svelte-ignore a11y_media_has_caption -->
  <video
    bind:this={video}
    autoplay
    playsinline
    class="h-full w-full object-contain"
    ontimeupdate={() => {
      if (!video) return
      localCur = video.currentTime
      if (Number.isFinite(video.duration) && video.duration > 0) localDur = video.duration
    }}
    onprogress={() => {
      if (!video) return
      try {
        const b = video.buffered
        for (let i = 0; i < b.length; i++) {
          if (b.start(i) <= localCur + 0.5 && localCur <= b.end(i) + 0.5) {
            localBuffered = b.end(i)
            break
          }
        }
      } catch {
        /* ignore */
      }
    }}
  ></video>

  {#if !hasMedia}
    <div class="absolute inset-0 grid place-items-center bg-black/80 text-center">
      <div>
        {#if $watchTogether.error}
          <p class="text-base font-bold text-red-300">{$watchTogether.error}</p>
          <button
            id="wt-stream-retry"
            data-focusable
            data-focus-self
            onclick={() => requestLanVideoStream(true)}
            class="mt-4 rounded-lg bg-brand px-5 py-2 text-sm font-bold text-black outline-none transition select:ring-4 select:ring-white/40"
          >Retry</button>
        {:else}
          <div class="mx-auto mb-3 h-8 w-8 animate-spin rounded-full border-2 border-white/20 border-t-brand"></div>
          <p class="text-base font-bold text-white">Connecting to {$watchTogether.hostName || 'host'}'s stream…</p>
          <p class="mt-1 text-xs text-white/50">Starts when they play an episode.</p>
        {/if}
      </div>
    </div>
  {/if}

  <!-- Crisp vector subtitle overlay synced over LAN (offline episodes) -->
  {#if $watchTogether.remoteSubtitles.length > 0}
    <div class="pointer-events-none absolute inset-x-8 bottom-12 flex flex-col items-center gap-1 text-center">
      {#each $watchTogether.remoteSubtitles as line}
        <span class="rounded bg-black/75 px-3 py-1 text-xl font-bold text-white drop-shadow">{line}</span>
      {/each}
    </div>
  {/if}

  <!-- Toast / connection warning -->
  {#if $watchTogether.toast || ($watchTogether.error && hasMedia)}
    <div class="pointer-events-none absolute right-6 top-6 rounded-full bg-black/75 px-4 py-1.5 text-xs font-bold text-white ring-1 ring-white/15">
      {$watchTogether.toast?.text ?? $watchTogether.error}
    </div>
  {/if}

  <!-- Controls overlay -->
  <div
    class="absolute inset-0 flex flex-col justify-between bg-gradient-to-b from-black/70 via-transparent to-black/85 p-6 transition-opacity duration-200 {overlay
      ? 'opacity-100'
      : 'pointer-events-none opacity-0'}"
  >
    <div class="flex items-center justify-between gap-4">
      <div class="min-w-0">
        <div class="flex items-center gap-2 text-xs font-bold uppercase tracking-wide text-brand">
          <span>Watching {$watchTogether.hostName || 'Host'}'s stream</span>
          {#if isDirectHttp}
            <span class="rounded bg-emerald-500/20 px-1.5 py-0.5 font-mono text-[10px] text-emerald-300 ring-1 ring-emerald-400/30">LAN HD</span>
          {/if}
        </div>
        {#if $watchTogether.playback}
          <div class="truncate text-lg font-extrabold text-white">
            {$watchTogether.playback.seriesTitle || $watchTogether.playback.title}
            {#if $watchTogether.playback.episodeNumber != null}
              · S{$watchTogether.playback.seasonNumber ?? 1} E{$watchTogether.playback.episodeNumber}
            {/if}
          </div>
        {/if}
      </div>
      <div class="flex items-center gap-2">
        <button
          id="wt-stream-sync"
          data-focusable
          data-focus-self
          onclick={switchGuestToSyncMode}
          class="rounded-lg bg-white/10 px-3.5 py-2 text-xs font-bold text-white outline-none transition select:bg-brand select:text-black"
        >Play on my device</button>
        <button
          id="wt-stream-lobby"
          data-focusable
          data-focus-self
          onclick={() => goto('/watch-together', { replaceState: true })}
          class="rounded-lg bg-white/10 px-3.5 py-2 text-xs font-bold text-white outline-none transition select:bg-brand select:text-black"
        >Room</button>
        <button
          id="wt-stream-leave"
          data-focusable
          data-focus-self
          onclick={() => {
            void leaveParty(false)
            void goto('/watch-together', { replaceState: true })
          }}
          class="rounded-lg bg-white/10 px-3.5 py-2 text-xs font-bold text-white outline-none transition select:bg-brand select:text-black"
        >Leave</button>
      </div>
    </div>

    <div class="flex flex-col gap-3">
      <!-- Interactive scrub bar -->
      <div class="flex items-center gap-3">
        <span class="w-14 text-right font-mono text-xs text-white/80">{fmt(shownTime)}</span>
        <div
          id="wt-stream-seek"
          bind:this={bar}
          data-focusable
          data-focus-self
          data-player-seek
          data-down="#wt-stream-toggle"
          role="slider"
          aria-label="Seek"
          aria-disabled={locked}
          aria-valuemin="0"
          aria-valuemax={Math.floor(dur)}
          aria-valuenow={Math.floor(shownTime)}
          tabindex="0"
          onpointerdown={onBarDown}
          onpointermove={onBarMove}
          onpointerup={onBarUp}
          onclick={onBarClick}
          class="group relative h-8 grow outline-none {locked ? 'cursor-not-allowed opacity-50' : 'cursor-pointer'}"
        >
          <div class="absolute inset-x-0 top-1/2 h-1.5 -translate-y-1/2 overflow-hidden rounded-full bg-white/20 transition-all group-select:h-2.5">
            {#if bufferedPct > 0}
              <div class="absolute inset-y-0 left-0 bg-white/30" style="width:{bufferedPct}%"></div>
            {/if}
            <div class="absolute inset-y-0 left-0 bg-brand" style="width:{progressPct}%"></div>
          </div>
          {#if !locked}
            <div
              class="absolute top-1/2 h-4 w-4 -translate-x-1/2 -translate-y-1/2 rounded-full bg-brand opacity-0 shadow transition-opacity group-select:opacity-100"
              style="left:{progressPct}%"
            ></div>
          {/if}
        </div>
        <span class="w-14 font-mono text-xs text-white/60">{fmt(dur)}</span>
      </div>

      <div class="flex items-center justify-between gap-4">
        <div class="flex items-center gap-2">
          <button
            id="wt-stream-toggle"
            data-focusable
            data-focus-self
            data-up="#wt-stream-seek"
            onclick={togglePlay}
            class="rounded-lg bg-brand px-5 py-2.5 text-sm font-bold text-black outline-none transition select:ring-4 select:ring-white/40 {locked
              ? 'opacity-50'
              : ''}"
          >{$watchTogether.playback?.playing ? 'Pause' : 'Play'}</button>
          <button
            id="wt-stream-back10"
            data-focusable
            data-focus-self
            data-up="#wt-stream-seek"
            onclick={() => skipBy(-10)}
            class="rounded-lg bg-white/10 px-3 py-2.5 text-xs font-bold text-white outline-none transition select:bg-brand select:text-black {locked
              ? 'opacity-45'
              : ''}"
            aria-label="Back 10 seconds">-10s</button>
          <button
            id="wt-stream-fwd10"
            data-focusable
            data-focus-self
            data-up="#wt-stream-seek"
            onclick={() => skipBy(10)}
            class="rounded-lg bg-white/10 px-3 py-2.5 text-xs font-bold text-white outline-none transition select:bg-brand select:text-black {locked
              ? 'opacity-45'
              : ''}"
            aria-label="Forward 10 seconds">+10s</button>
        </div>

        <div class="flex flex-wrap items-center gap-2">
          <button
            id="wt-stream-mute"
            data-focusable
            data-focus-self
            data-up="#wt-stream-seek"
            onclick={toggleMute}
            class="rounded-lg bg-white/10 px-3 py-2 text-xs font-bold text-white outline-none transition select:bg-brand select:text-black"
          >{localMuted ? 'Unmute Here' : 'Mute Here'}</button>
          {#if !isDirectHttp}
            <div class="flex items-center gap-1 rounded-lg bg-white/10 px-2 py-1">
              <button
                id="wt-stream-sync-toggle"
                data-focusable
                data-focus-self
                onclick={() => {
                  showOverlay()
                  setRoomAudioSync(!$watchTogether.roomAudioSync)
                }}
                class="rounded px-2 py-1 text-xs font-bold text-white outline-none transition select:bg-brand select:text-black"
              >Echo Sync: {$watchTogether.roomAudioSync ? `${$watchTogether.appliedHostAudioDelayMs}ms` : 'Off'}</button>
              <button
                id="wt-stream-sync-minus"
                data-focusable
                data-focus-self
                onclick={() => {
                  showOverlay()
                  nudgeRoomAudioOffset(-10)
                }}
                class="rounded bg-white/10 px-2 py-1 text-xs font-bold text-white outline-none transition select:bg-brand select:text-black"
              >-10ms</button>
              <button
                id="wt-stream-sync-plus"
                data-focusable
                data-focus-self
                onclick={() => {
                  showOverlay()
                  nudgeRoomAudioOffset(10)
                }}
                class="rounded bg-white/10 px-2 py-1 text-xs font-bold text-white outline-none transition select:bg-brand select:text-black"
              >+10ms</button>
            </div>
          {/if}
          <span class="text-xs {locked ? 'font-semibold text-amber-300/90' : 'text-white/50'}">
            {locked ? 'Host-only controls' : 'Anyone can control'}
          </span>
        </div>
      </div>
    </div>
  </div>
</div>
