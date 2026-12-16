<script lang="ts" module>
  import type { BifIndex } from '$lib/playback/bif'

  /** One episode's decoded seek pictures. Recently used ones stay decoded, so skimming back and forth redraws at once. */
  export class BifFrames {
    private cache = new Map<number, Promise<ImageBitmap | null>>()
    private readonly bytes: Uint8Array
    readonly index: BifIndex
    constructor(bytes: Uint8Array, index: BifIndex) {
      this.bytes = bytes
      this.index = index
    }

    frame(i: number): Promise<ImageBitmap | null> {
      const hit = this.cache.get(i)
      if (hit) {
        this.cache.delete(i) // most recently used last
        this.cache.set(i, hit)
        return hit
      }
      const f = this.index.frames[i]
      const jpeg = f ? new Blob([this.bytes.subarray(f.start, f.end) as BlobPart], { type: 'image/jpeg' }) : null
      const p = jpeg ? createImageBitmap(jpeg).catch(() => null) : Promise.resolve(null)
      this.cache.set(i, p)
      while (this.cache.size > 32) {
        const [oldest, old] = this.cache.entries().next().value!
        this.cache.delete(oldest)
        void old.then((b) => b?.close())
      }
      return p
    }

    close(): void {
      for (const p of this.cache.values()) void p.then((b) => b?.close())
      this.cache.clear()
    }
  }
</script>

<script lang="ts">
  import { fade } from 'svelte/transition'
  import { frameAt } from '$lib/playback/bif'

  // The card above the seek bar while skimming: the scene at the skim position (Crunchyroll's own thumbnails),
  // its time, the part of the episode it's in (Intro, Credits…) and how fast a held trigger is skimming.
  // Without thumbnails for this episode it's just the time.
  let {
    frames,
    loading,
    time,
    timeText,
    part = '',
    partTone = 'amber',
    skim = 1,
    pct,
    barWidth
  }: {
    frames: BifFrames | null
    loading: boolean
    time: number
    timeText: string
    part?: string
    partTone?: 'amber' | 'sky'
    skim?: number
    pct: number
    barWidth: number
  } = $props()

  const CARD_W = 240 // px; the time labels beside the bar (w-16 + gap) give it a little room past the bar's ends
  const SLACK = 72
  const withPicture = $derived(!!frames || loading)
  const half = $derived(withPicture ? CARD_W / 2 : 48)
  const left = $derived(Math.max(half - SLACK, Math.min(barWidth - half + SLACK, pct * barWidth)))

  let canvas: HTMLCanvasElement | undefined = $state()
  let drawn = $state(false)
  let shownFrame = -1
  let wantedFrame = -1
  let boundFrames: BifFrames | null = null

  // Draw the picture for the skim position; the previous one stays up until the next is decoded (no flashes), and
  // the next few in the direction of travel decode ahead so a skim never waits on them.
  $effect(() => {
    const f = frames
    const c = canvas
    if (f !== boundFrames) {
      // another episode's pictures (or none yet): nothing of the old one may stay on screen
      boundFrames = f
      shownFrame = wantedFrame = -1
      drawn = false
    }
    if (!f || !c) return
    const i = frameAt(f.index, time)
    if (i === wantedFrame) return
    const dir = wantedFrame < 0 || i >= wantedFrame ? 1 : -1
    wantedFrame = i
    void f.frame(i).then((bmp) => {
      if (!bmp || wantedFrame !== i || shownFrame === i) return
      if (c.width !== bmp.width || c.height !== bmp.height) {
        c.width = bmp.width
        c.height = bmp.height
      }
      c.getContext('2d')?.drawImage(bmp, 0, 0)
      shownFrame = i
      drawn = true
    })
    for (let k = 1; k <= 3; k++) {
      const j = i + dir * k
      if (j >= 0 && j < f.index.frames.length) void f.frame(j)
    }
  })
</script>

<div
  class="pointer-events-none absolute bottom-full z-10 mb-3 flex -translate-x-1/2 flex-col items-center gap-1.5 transition-[left] duration-75 ease-linear"
  style="left:{left}px"
  transition:fade={{ duration: 120 }}
  aria-hidden="true"
>
  {#if withPicture}
    <div
      class="relative overflow-hidden rounded-lg bg-black shadow-[0_10px_30px_rgba(0,0,0,0.65)] ring-1 ring-white/20"
      style="width:{CARD_W}px;height:{CARD_W * (9 / 16)}px"
    >
      <canvas bind:this={canvas} class="h-full w-full object-contain transition-opacity duration-100 {drawn ? 'opacity-100' : 'opacity-0'}"></canvas>
      {#if !drawn}<div class="absolute inset-0 animate-pulse bg-white/[0.07]"></div>{/if}
      {#if skim > 1}
        <span class="absolute right-1.5 top-1.5 rounded-md bg-black/75 px-1.5 py-0.5 text-[11px] font-black tracking-wide text-brand">{skim}× ⟫</span>
      {/if}
    </div>
  {/if}
  <span class="flex items-center gap-1.5 whitespace-nowrap rounded-full bg-black/80 px-2.5 py-1 text-xs font-bold text-white ring-1 ring-white/10">
    {#if part}
      <span class="h-1.5 w-1.5 rounded-full {partTone === 'sky' ? 'bg-sky-400' : 'bg-amber-400'}"></span>
      <span class="text-white/75">{part}</span>
      <span class="text-white/35">·</span>
    {/if}
    <span class="font-mono">{timeText}</span>
    {#if skim > 1 && !withPicture}<span class="text-brand">{skim}×</span>{/if}
  </span>
</div>
