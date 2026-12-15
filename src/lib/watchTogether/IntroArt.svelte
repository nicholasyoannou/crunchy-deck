<script lang="ts">
  import type { IntroScene } from './intro'
  import { playSound } from './sounds'

  // Line-art scenes for the Watch Together explainer, in the style of the Switch 2's feature
  // introductions: pen-like outlines, flat fills, one accent colour (Crunchyroll orange).
  let { scene }: { scene: Exclude<IntroScene, 'done'> } = $props()

  const INK = '#ececec'
  const BODY = '#4b5260'
  const ACCENT = '#F47521'
  type Look = { skin: string; hair: string; shirt: string; style: 'short' | 'bob' | 'bun' }
  // Mid-tone hair so it still reads as hair against the dark page.
  const A: Look = { skin: '#f2c6a0', hair: '#7a5236', shirt: '#8e97aa', style: 'bob' }
  const B: Look = { skin: '#8a5a3c', hair: '#4a4f5c', shirt: '#c9c9cf', style: 'bun' }
  const C: Look = { skin: '#c98e6a', hair: '#a0522d', shirt: '#7aa6a1', style: 'short' }

  // Easter egg: tapping the host's crown bursts out manga-style glyphs (sparkles, hearts, "!", emanata).
  const GLYPHS = (['star', 'heart', 'bang', 'star', 'marks', 'star', 'heart', 'bang'] as const).map((kind, i) => {
    const a = -Math.PI / 2 + (i - 3.5) * 0.42
    const d = 46 + (i % 3) * 10
    return { kind, dx: Math.cos(a) * d, dy: Math.sin(a) * d, rot: (i % 2 ? 1 : -1) * (40 + i * 10), light: i % 2 === 1 }
  })
  let bursts = $state<{ id: number; x: number; y: number }[]>([])
  let nextId = 0
  async function burst(crown: Element, x: number, y: number) {
    playSound('glyphs')
    crown.animate(
      [{ transform: 'rotate(0)' }, { transform: 'rotate(-14deg)' }, { transform: 'rotate(12deg)' }, { transform: 'rotate(-6deg)' }, { transform: 'rotate(0)' }],
      { duration: 450 }
    )
    const id = nextId++
    bursts.push({ id, x, y })
    await wait(950)
    bursts = bursts.filter((b) => b.id !== id)
  }

  // Only one easter egg plays at a time: taps while one is running are ignored.
  let busy = false
  async function exclusive(effect: () => Promise<void>) {
    if (busy) return
    busy = true
    try {
      await effect()
    } catch {
      /* the page changed mid-effect */
    } finally {
      busy = false
    }
  }
  const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
  const frames = (ms: number, step: (p: number) => void) =>
    new Promise<void>((done) => {
      const t0 = performance.now()
      const tick = (t: number) => {
        const p = Math.min(1, (t - t0) / ms)
        step(p)
        if (p < 1) requestAnimationFrame(tick)
        else done()
      }
      requestAnimationFrame(tick)
    })
  const hop = (el: Element, px: number) =>
    el.animate(
      [{ transform: 'translateY(0)' }, { transform: `translateY(-${px}px)` }, { transform: 'translateY(0)' }, { transform: `translateY(-${px / 2}px)` }, { transform: 'translateY(0)' }],
      { duration: 520, easing: 'ease-out' }
    )

  // Little sparkles that pop and twist away.
  let sparks = $state<{ id: number; x: number; y: number; s: number; color: string; delay: number }[]>([])
  function addSparks(list: [number, number, number, string?][]) {
    list.forEach(([x, y, s, color], i) => {
      const id = nextId++
      sparks.push({ id, x, y, s, color: color ?? (i % 2 ? INK : ACCENT), delay: i * 70 })
      setTimeout(() => (sparks = sparks.filter((k) => k.id !== id)), i * 70 + 650)
    })
  }
  const star = (s: number) =>
    `M0 ${-s} L${0.28 * s} ${-0.28 * s} L${s} 0 L${0.28 * s} ${0.28 * s} L0 ${s} L${-0.28 * s} ${0.28 * s} L${-s} 0 L${-0.28 * s} ${-0.28 * s} Z`

  // The globe (page 2). Its meridians at rest: the centre line, the inner ellipse, and one hidden under the outline.
  // Spinning only shifts their angle, and whole half-turns land back on exactly this drawing, so nothing jumps.
  const GX = 160
  const GY = 78
  const MERIDIANS = [0, Math.asin(13 / 30), Math.PI / 2]
  let spinAngle = $state(0)
  const spin = (halfTurns: number, ms: number) =>
    frames(ms, (p) => (spinAngle = (1 - (1 - p) ** 3) * halfTurns * Math.PI)).then(() => (spinAngle = 0))

  // Tap the globe: it spins up while a comet orbits it twice (dimmed while it passes behind).
  let comet = $state<{ x: number; y: number; hidden: boolean }[]>([])
  async function orbit() {
    playSound('orbit')
    void spin(6, 1600)
    const tilt = (-18 * Math.PI) / 180
    const trail: { x: number; y: number; hidden: boolean }[] = []
    await frames(1600, (p) => {
      const a = -Math.PI / 2 + (1 - (1 - p) ** 2) * Math.PI * 4
      const ex = 46 * Math.cos(a)
      const ey = 13 * Math.sin(a)
      trail.unshift({
        x: GX + ex * Math.cos(tilt) - ey * Math.sin(tilt),
        y: GY + ex * Math.sin(tilt) + ey * Math.cos(tilt),
        hidden: Math.sin(a) < 0 && Math.abs(ex) < 30
      })
      comet = [0, 2, 4, 6, 8, 10, 12, 14].map((i) => trail[i]).filter(Boolean)
    })
    comet = []
    addSparks([[GX + 40, GY - 26, 7], [GX + 50, GY - 8, 4], [GX - 44, GY - 20, 5], [GX + 22, GY - 40, 4]])
    await wait(930)
  }

  // Tap the girl, then the man: a ping flies through the globe to him, and he sends a heart back.
  let youEl: SVGGElement | undefined = $state()
  let friendEl: SVGGElement | undefined = $state()
  let arcLeft: SVGPathElement | undefined = $state()
  let arcRight: SVGPathElement | undefined = $state()
  let armedAt = 0
  let orb = $state<{ x: number; y: number; heart: boolean } | null>(null)
  let pings = $state<{ id: number; kind: 'ring' | 'flash' | 'bang' }[]>([])
  function tapYou() {
    if (busy || !youEl) return
    armedAt = performance.now()
    playSound('press')
    youEl.animate([{ transform: 'translateY(0)' }, { transform: 'translateY(-4px)' }, { transform: 'translateY(0)' }], { duration: 260, easing: 'ease-out' })
  }
  function tapFriend() {
    if (performance.now() - armedAt > 4000) return
    armedAt = 0
    void exclusive(ping)
  }
  function along(path: SVGPathElement, ms: number, reverse: boolean, heart: boolean) {
    const length = path.getTotalLength()
    return frames(ms, (p) => {
      const q = path.getPointAtLength((reverse ? 1 - p : p) * length)
      orb = { x: q.x, y: q.y, heart }
    })
  }
  function pingFx(kind: 'ring' | 'flash' | 'bang', life: number) {
    const id = nextId++
    pings.push({ id, kind })
    setTimeout(() => (pings = pings.filter((k) => k.id !== id)), life)
  }
  async function ping() {
    if (!arcLeft || !arcRight || !youEl || !friendEl) return
    playSound('press')
    void spin(2, 800)
    await along(arcLeft, 480, false, false)
    playSound('ting')
    pingFx('ring', 500)
    await along(arcRight, 480, true, false)
    orb = null
    playSound('glyphs')
    hop(friendEl, 8)
    pingFx('flash', 600)
    pingFx('bang', 800)
    await wait(350)
    await along(arcRight, 450, false, true)
    await along(arcLeft, 450, true, true)
    orb = null
    playSound('press')
    hop(youEl, 6)
    addSparks([[66, 70, 6, '#ff6b9a']])
    await wait(650)
  }
</script>

<!-- A generic handheld, centred on (0,0): body, white screen with an orange play mark, sticks and buttons. -->
{#snippet handheld(x: number, y: number, s: number, rot = 0)}
  <g transform="translate({x} {y}) rotate({rot}) scale({s})">
    <rect x="-62" y="-26" width="124" height="52" rx="20" fill={BODY} stroke={INK} stroke-width="3.2" />
    <rect x="-32" y="-19" width="64" height="38" rx="3" fill="#f4f4f4" stroke={INK} stroke-width="2.6" />
    <path d="M-5 -8 L8 0 L-5 8 Z" fill={ACCENT} />
    <circle cx="-47" cy="-8" r="6" fill="none" stroke={INK} stroke-width="2" />
    <path d="M-47 6 v9 M-51.5 10.5 h9" stroke={INK} stroke-width="2" stroke-linecap="round" />
    <circle cx="47" cy="9" r="6" fill="none" stroke={INK} stroke-width="2" />
    <circle cx="42" cy="-12" r="2" fill={INK} /><circle cx="52" cy="-12" r="2" fill={INK} />
    <circle cx="47" cy="-17" r="2" fill={INK} /><circle cx="47" cy="-7" r="2" fill={INK} />
  </g>
{/snippet}

<!-- A person from the waist up: head, neck, shoulders, sleeves bending down to a handheld held at the waist. -->
{#snippet person(x: number, y: number, s: number, look: Look, rot = 0)}
  <g transform="translate({x} {y}) scale({s})" stroke={INK} stroke-width="1.9" stroke-linejoin="round" stroke-linecap="round">
    {#if look.style === 'bob'}
      <path d="M-19 -4 C-22 -34 22 -34 19 -4 L20 14 C12 18 -12 18 -20 14 Z" fill={look.hair} />
    {/if}
    <rect x="-5.5" y="6" width="11" height="16" fill={look.skin} />
    <path d="M-29 84 L-29 42 C-29 29 -19 21 -7 20 L7 20 C19 21 29 29 29 42 L29 84 Z" fill={look.shirt} />
    <path d="M0 20 L-6 28 M0 20 L6 28" fill="none" />
    <circle cx="0" cy="-8" r="16" fill={look.skin} />
    {#if look.style === 'short'}
      <path d="M-16 -8 C-18 -30 18 -32 16 -9 C10 -17 -4 -19 -16 -8 Z" fill={look.hair} />
    {:else if look.style === 'bun'}
      <circle cx="2" cy="-28" r="7" fill={look.hair} />
      <path d="M-16 -8 C-17 -28 17 -28 16 -8 C8 -15 -8 -15 -16 -8 Z" fill={look.hair} />
    {:else}
      <path d="M-16 -6 C-17 -29 17 -29 16 -6 C12 -14 0 -17 -10 -12 C-12 -9 -14 -7 -16 -6 Z" fill={look.hair} />
    {/if}
    <circle cx="-5.5" cy="-6" r="1.7" fill="#1b1b1b" stroke="none" />
    <circle cx="5.5" cy="-6" r="1.7" fill="#1b1b1b" stroke="none" />
    <path d="M-4 1.5 Q0 5 4 1.5" stroke="#1b1b1b" stroke-width="1.5" fill="none" />
    <!-- sleeves: an ink stroke with the shirt colour drawn inside it -->
    <path d="M-25 34 C-33 48 -32 58 -22 64 M25 34 C33 48 32 58 22 64" fill="none" stroke={INK} stroke-width="12" />
    <path d="M-25 34 C-33 48 -32 58 -22 64 M25 34 C33 48 32 58 22 64" fill="none" stroke={look.shirt} stroke-width="8.2" />
    {@render handheld(0, 64, 0.42, rot)}
    <circle cx="-23" cy="65" r="5" fill={look.skin} />
    <circle cx="23" cy="65" r="5" fill={look.skin} />
  </g>
{/snippet}

<!-- The host's crown, base centred on (x, y). Tap it for a burst of glyphs. -->
{#snippet crown(x: number, y: number, s: number)}
  <g transform="translate({x} {y}) scale({s})">
    <!-- svelte-ignore a11y_click_events_have_key_events -->
    <g class="crown" role="button" tabindex="-1" aria-label="Crown" onclick={(e) => { const el = e.currentTarget; void exclusive(() => burst(el, x, y - 10 * s)) }}>
      <rect x="-24" y="-28" width="48" height="34" fill="transparent" />
      <path d="M-14 0 L-18 -16 L-8 -8 L0 -20 L8 -8 L18 -16 L14 0 Z" fill={ACCENT} stroke={INK} stroke-width="2.2" stroke-linejoin="round" />
    </g>
  </g>
{/snippet}

<!-- Three short "))) " signal arcs pointing right; flip with a negative scale. -->
{#snippet waves(x: number, y: number, dir: 1 | -1 = 1, s = 1)}
  <g transform="translate({x} {y}) scale({dir * s} {s})" fill="none" stroke={ACCENT} stroke-width="3" stroke-linecap="round">
    <path class="wave" d="M0 -6 A8 8 0 0 1 0 6" />
    <path class="wave w2" d="M7 -12 A15 15 0 0 1 7 12" />
    <path class="wave w3" d="M14 -18 A22 22 0 0 1 14 18" />
  </g>
{/snippet}

<svg viewBox="0 0 320 220" class="h-full w-full overflow-visible" aria-hidden="true">
  <defs>
    <!-- a slight wobble so the outlines read as drawn by hand -->
    <filter id="wt-pen" x="-5%" y="-5%" width="110%" height="110%">
      <feTurbulence type="fractalNoise" baseFrequency="0.035" numOctaves="2" seed="7" />
      <feDisplacementMap in="SourceGraphic" scale="1.8" />
    </filter>
    <clipPath id="wt-bubble"><circle cx="232" cy="92" r="60" /></clipPath>
  </defs>

  <g filter="url(#wt-pen)" stroke-linecap="round">
    {#if scene === 'intro'}
      {@render person(92, 100, 1, A, -6)}
      {@render crown(92, 64, 1)}
      <path d="M124 44 l6 -9 M134 52 l10 -5 M136 64 l11 1" stroke={ACCENT} stroke-width="3" />
      <circle cx="232" cy="92" r="60" fill="#ffffff08" stroke={ACCENT} stroke-width="3" />
      <path d="M176 112 L158 128 L182 122" fill="#1e1e1e" stroke={ACCENT} stroke-width="3" stroke-linejoin="round" />
      <g clip-path="url(#wt-bubble)">
        {@render person(208, 84, 0.62, B, 4)}
        {@render person(258, 100, 0.62, C, -4)}
      </g>
    {:else if scene === 'internet'}
      <path bind:this={arcLeft} class="dash" d="M84 132 C96 86 118 78 132 80" fill="none" stroke={ACCENT} stroke-width="3" stroke-dasharray="2 8" />
      <path bind:this={arcRight} class="dash" d="M236 132 C224 86 202 78 188 80" fill="none" stroke={ACCENT} stroke-width="3" stroke-dasharray="2 8" />
      <!-- svelte-ignore a11y_click_events_have_key_events -->
      <g bind:this={youEl} class="tap" role="button" tabindex="-1" aria-label="You" onclick={tapYou}>
        {@render person(66, 112, 0.85, A, -4)}
      </g>
      <!-- svelte-ignore a11y_click_events_have_key_events -->
      <g bind:this={friendEl} class="tap" role="button" tabindex="-1" aria-label="Your friend" onclick={tapFriend}>
        {@render person(254, 112, 0.85, C, 4)}
      </g>
      <!-- svelte-ignore a11y_click_events_have_key_events -->
      <g class="tap" role="button" tabindex="-1" aria-label="Globe" transform="translate({GX} {GY})" onclick={() => exclusive(orbit)}>
        <circle r="38" fill="transparent" />
        <circle r="30" fill="#2f3540" stroke={INK} stroke-width="2.4" />
        {#each MERIDIANS as m}
          <ellipse rx={Math.max(0.01, 30 * Math.abs(Math.sin(m + spinAngle)))} ry="30" fill="none" stroke={INK} stroke-width="2" />
        {/each}
        <path d="M-27 -11 H27 M-27 11 H27" stroke={INK} stroke-width="2" />
      </g>
      <rect x="126" y="118" width="68" height="22" rx="11" fill="#1e1e1e" stroke={ACCENT} stroke-width="2.4" />
      <text x="160" y="133.5" text-anchor="middle" font-family="Geist Mono, monospace" font-size="11.5" font-weight="700" fill={ACCENT}>K7M-2P9</text>
    {:else if scene === 'lan'}
      <g transform="translate(160 50)">
        <path d="M-22 -10 L-28 -34 M22 -10 L28 -34" stroke={INK} stroke-width="2.4" />
        <rect x="-36" y="-12" width="72" height="24" rx="7" fill={BODY} stroke={INK} stroke-width="2.4" />
        <circle cx="-10" cy="0" r="2.6" fill={ACCENT} /><circle cx="0" cy="0" r="2.6" fill={ACCENT} /><circle cx="10" cy="0" r="2.6" fill={ACCENT} />
      </g>
      {@render waves(120, 66, -1, 0.9)}
      {@render waves(200, 66, 1, 0.9)}
      {@render person(84, 118, 0.85, B, 5)}
      {@render person(236, 118, 0.85, A, -5)}
      <g transform="translate(272 34)" fill="none" stroke={INK} stroke-width="2.2" opacity="0.6">
        <path d="M-14 6 H12 A8 8 0 0 0 10 -9 A11 11 0 0 0 -10 -8 A7 7 0 0 0 -14 6 Z" />
        <path d="M-17 -14 L17 14" stroke={ACCENT} stroke-width="2.6" />
      </g>
    {:else if scene === 'setup'}
      <!-- Your handheld (with a one-time download badge) shares its screen over Wi-Fi to friends' handhelds. -->
      {@render handheld(104, 112, 1.05, -4)}
      <g transform="translate(166 82)">
        <circle r="13" fill={ACCENT} stroke={INK} stroke-width="2.2" />
        <path d="M0 -6 V4 M-4.5 0 L0 4.5 L4.5 0 M-6 8 H6" fill="none" stroke="#ffffff" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" />
      </g>
      {@render waves(182, 112, 1, 1)}
      {@render handheld(262, 80, 0.62, 6)}
      {@render handheld(262, 146, 0.62, -6)}
    {/if}
  </g>

  {#each comet as c, i}
    <circle
      cx={c.x}
      cy={c.y}
      r={i ? 2.9 - i * 0.3 : 3.4}
      fill={ACCENT}
      stroke={i ? 'none' : INK}
      stroke-width="1.2"
      opacity={c.hidden ? (i ? 0.08 : 0.15) : i ? 0.62 - i * 0.07 : 1}
    />
  {/each}
  {#each pings as k (k.id)}
    {#if k.kind === 'ring'}
      <circle class="pulse-ring" cx={GX} cy={GY} r="30" fill="none" stroke={ACCENT} stroke-width="3" />
    {:else if k.kind === 'flash'}
      <rect class="screen-flash" x="242.6" y="159.6" width="22.8" height="13.6" rx="1.5" fill={ACCENT} />
    {:else}
      <g class="bang"><text text-anchor="middle" font-size="15" font-weight="900" fill={ACCENT} stroke={INK} stroke-width="0.6">!</text></g>
    {/if}
  {/each}
  {#if orb}
    <g transform="translate({orb.x} {orb.y})">
      {#if orb.heart}
        <path d="M0 4 C-7 -1 -5 -7 0 -3 C5 -7 7 -1 0 4 Z" fill="#ff6b9a" stroke={INK} stroke-width="1" />
      {:else}
        <circle r="4.2" fill={ACCENT} stroke={INK} stroke-width="1.2" />
      {/if}
    </g>
  {/if}
  {#each sparks as k (k.id)}
    <g class="spark" style="--x:{k.x}px;--y:{k.y}px;animation-delay:{k.delay}ms"><path d={star(k.s)} fill={k.color} /></g>
  {/each}
  {#each bursts as b (b.id)}
    {#each GLYPHS as g}
      <g class="glyph" style="--x0:{b.x}px;--y0:{b.y}px;--tx:{b.x + g.dx}px;--ty:{b.y + g.dy}px;--rot:{g.rot}deg">
        {#if g.kind === 'star'}
          <path d="M0 -6 L1.7 -1.7 L6 0 L1.7 1.7 L0 6 L-1.7 1.7 L-6 0 L-1.7 -1.7 Z" fill={g.light ? INK : ACCENT} />
        {:else if g.kind === 'heart'}
          <path d="M0 4 C-7 -1 -5 -7 0 -3 C5 -7 7 -1 0 4 Z" fill="#ff6b9a" stroke={INK} stroke-width="1" />
        {:else if g.kind === 'bang'}
          <text y="5" text-anchor="middle" font-size="14" font-weight="900" fill={ACCENT} stroke={INK} stroke-width="0.6">!</text>
        {:else}
          <path d="M-5 -4 l-3 -5 M0 -5 v-6 M5 -4 l3 -5" stroke={ACCENT} stroke-width="2" stroke-linecap="round" />
        {/if}
      </g>
    {/each}
  {/each}
</svg>

<style>
  .wave {
    animation: wave 1.8s ease-in-out infinite;
  }
  .w2 {
    animation-delay: 0.2s;
  }
  .w3 {
    animation-delay: 0.4s;
  }
  .dash {
    animation: dash 1.2s linear infinite;
  }
  .tap {
    cursor: pointer;
  }
  /* tap-only easter eggs (never reached with the D-pad): no focus outline when tapped */
  .tap,
  .crown {
    outline: none;
  }
  .pulse-ring {
    transform-box: fill-box;
    transform-origin: center;
    animation: pulse-ring 0.5s ease-out both;
  }
  @keyframes pulse-ring {
    to {
      transform: scale(1.7);
      opacity: 0;
    }
  }
  .screen-flash {
    animation: screen-flash 0.6s both;
  }
  @keyframes screen-flash {
    0%,
    100% {
      opacity: 0;
    }
    40% {
      opacity: 0.9;
    }
  }
  .bang {
    animation: bang 0.8s cubic-bezier(0.3, 1.6, 0.5, 1) both;
  }
  @keyframes bang {
    0% {
      transform: translate(276px, 90px) scale(0);
    }
    30% {
      transform: translate(276px, 90px) scale(1.3);
      opacity: 1;
    }
    100% {
      transform: translate(276px, 84px) scale(1);
      opacity: 0;
    }
  }
  .spark {
    animation: spark 0.6s both;
  }
  @keyframes spark {
    0% {
      transform: translate(var(--x), var(--y)) scale(0);
    }
    50% {
      transform: translate(var(--x), var(--y)) scale(1.2) rotate(45deg);
      opacity: 1;
    }
    100% {
      transform: translate(var(--x), var(--y)) scale(0) rotate(90deg);
      opacity: 0;
    }
  }
  .crown {
    cursor: pointer;
    transform-box: fill-box;
    transform-origin: 50% 100%;
  }
  .glyph {
    animation: glyph 0.9s cubic-bezier(0.2, 0.8, 0.3, 1) both;
  }
  @keyframes glyph {
    0% {
      transform: translate(var(--x0), var(--y0)) scale(0.3);
      opacity: 1;
    }
    55% {
      transform: translate(var(--tx), var(--ty)) scale(1.1) rotate(calc(var(--rot) / 3));
      opacity: 1;
    }
    100% {
      transform: translate(var(--tx), calc(var(--ty) + 6px)) scale(0.9) rotate(var(--rot));
      opacity: 0;
    }
  }
  @keyframes wave {
    0%,
    100% {
      opacity: 0.25;
    }
    40% {
      opacity: 1;
    }
  }
  @keyframes dash {
    to {
      stroke-dashoffset: -20;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .wave,
    .dash {
      animation: none;
    }
    .glyph,
    .spark {
      display: none;
    }
  }
</style>
