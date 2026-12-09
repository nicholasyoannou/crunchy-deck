<script lang="ts">
  import { fade } from 'svelte/transition'
  import { themePlayer } from './themePlayer'
  import ButtonGlyph from './ButtonGlyph.svelte'

  // Same look and buttons as the trailer player (electron/trailerUi.ts): A play/pause, Left/Right 10s, B close;
  // Y swaps to the karaoke version (kara.moe) and back, carrying on from the same point.
  let video: HTMLVideoElement | undefined = $state()
  let time = $state(0)
  let duration = $state(0)
  let paused = $state(true)
  let ended = $state(false)
  let shown = $state(true)
  let failed = $state(false)
  // The open song's file, kept through the close fade: blanking it there made the fading <video> raise an error that
  // could land on the next song's player.
  let src = $state('')
  let sing = $state(false) // playing the karaoke version
  let resumeAt = 0 // where to pick up after swapping versions
  let hideTimer: ReturnType<typeof setTimeout> | undefined

  const fmt = (s: number) => {
    const t = Math.max(0, Math.floor(s || 0))
    return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`
  }

  function show() {
    shown = true
    clearTimeout(hideTimer)
    hideTimer = setTimeout(() => {
      if (video && !video.paused) shown = false
    }, 3000)
  }

  $effect(() => {
    if (!$themePlayer.open) return
    // Each song starts fresh: nothing (position, paused/ended, error) carries over from the last one.
    src = $themePlayer.src
    sing = false
    resumeAt = 0
    time = duration = 0
    paused = true
    ended = failed = false
    show()
    const onCmd = (e: Event) => {
      const cmd = (e as CustomEvent<string>).detail
      const v = video
      if (v && cmd === 'toggle') {
        if (v.ended) v.currentTime = 0
        void (v.paused || v.ended ? v.play() : v.pause())
      }
      if (v && cmd === 'back') v.currentTime = Math.max(0, v.currentTime - 10)
      if (v && cmd === 'forward' && v.duration) v.currentTime = Math.min(v.duration - 0.5, v.currentTime + 10)
      if (cmd === 'karaoke' && $themePlayer.karaoke) {
        resumeAt = v?.currentTime ?? 0
        sing = !sing
        src = sing ? $themePlayer.karaoke : $themePlayer.src
        failed = false
      }
      show()
    }
    window.addEventListener('cr:theme-cmd', onCmd)
    return () => {
      window.removeEventListener('cr:theme-cmd', onCmd)
      clearTimeout(hideTimer)
      video?.pause() // silent while it fades out
    }
  })
</script>

{#if $themePlayer.open}
  <div id="theme-player" class="fixed inset-0 z-[70] bg-black" transition:fade={{ duration: 150 }}>
    <!-- svelte-ignore a11y_media_has_caption -->
    <video
      bind:this={video}
      {src}
      autoplay
      playsinline
      ontimeupdate={(e) => (time = e.currentTarget.currentTime)}
      ondurationchange={(e) => (duration = e.currentTarget.duration)}
      onloadedmetadata={(e) => {
        if (resumeAt) e.currentTarget.currentTime = Math.min(resumeAt, e.currentTarget.duration - 0.5)
        resumeAt = 0
      }}
      onplay={() => (paused = ended = false)}
      onpause={() => (paused = true)}
      onended={() => (ended = true)}
      onerror={() => (failed = true)}
      onclick={() => window.dispatchEvent(new CustomEvent('cr:theme-cmd', { detail: 'toggle' }))}
      class="h-full w-full object-contain"
    ></video>

    {#if failed}
      <div class="absolute inset-0 grid place-items-center text-center">
        <div>
          <p class="mb-1 font-bold text-white">This video couldn't be played</p>
          <p class="text-sm text-white/55">{sing ? 'kara.moe' : 'AnimeThemes'} may be unreachable right now.</p>
        </div>
      </div>
    {/if}

    <div
      class="pointer-events-none absolute inset-0 flex flex-col justify-between transition-opacity duration-300 {shown || paused || failed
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
          <div class="h-1.5 flex-1 overflow-hidden rounded-full bg-white/25">
            <div class="h-full bg-brand" style="width:{duration ? (time / duration) * 100 : 0}%"></div>
          </div>
          <span class="font-mono text-sm font-semibold text-white/80">{fmt(time)} / {fmt(duration)}</span>
        </div>
        <div class="mt-3.5 flex items-center gap-6 text-sm font-semibold text-white/70">
          <span class="inline-flex items-center gap-2"><ButtonGlyph button="a" size="xs" />{ended ? 'Replay' : paused ? 'Play' : 'Pause'}</span>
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

