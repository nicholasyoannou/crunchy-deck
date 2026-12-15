<script lang="ts">
  // Your avatar and the host's, acting out the join: a pulse runs between you while connecting, you bump
  // together with a burst of confetti when it works, and drift apart over a broken link when it doesn't.
  let { kind, you, them }: { kind: 'connecting' | 'success' | 'fail'; you: string; them: string | null } = $props()

  const COLORS = ['#F47521', '#38BDF8', '#FBBF24', '#FF5C8A', '#34D399']
  const confetti = Array.from({ length: 18 }, (_, i) => {
    const a = (i / 18) * Math.PI * 2
    const d = 85 + (i % 3) * 25
    return { x: Math.cos(a) * d, y: Math.sin(a) * d * 0.75, r: (i * 67) % 360, c: COLORS[i % COLORS.length], dot: i % 2 === 0 }
  })
</script>

<div class="art relative flex h-36 w-[20rem] items-center justify-between {kind}" aria-hidden="true">
  {#if kind === 'fail'}
    <span class="half left"></span>
    <span class="half right"></span>
  {:else}
    <span class="link"></span>
  {/if}
  {#if kind === 'connecting'}
    <span class="pulse"></span>
  {/if}

  <img class="av you ring-4 ring-brand" src={you} alt="" />
  {#if them}
    <img class="av them ring-4 ring-sky-400" src={them} alt="" />
  {:else}
    <span class="av them grid place-items-center bg-surface-2 text-4xl font-black text-white/40 ring-4 ring-white/15">?</span>
  {/if}

  {#if kind === 'success'}
    <span class="burst"></span>
    {#each confetti as p}
      <span class="bit" class:dot={p.dot} style="--x:{p.x}px;--y:{p.y}px;--r:{p.r}deg;background:{p.c}"></span>
    {/each}
    <span class="badge bg-emerald-400 text-black">
      <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12l5 5l10 -10" /></svg>
    </span>
  {:else if kind === 'fail'}
    <span class="badge shake bg-red-500 text-white">
      <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="3.5" stroke-linecap="round"><path d="M18 6L6 18M6 6l12 12" /></svg>
    </span>
  {/if}
</div>

<style>
  .art {
    animation: art-in 0.3s ease-out both;
  }
  .av {
    position: relative;
    z-index: 1;
    height: 6rem;
    width: 6rem;
    border-radius: 9999px;
    object-fit: cover;
    transition:
      filter 0.5s,
      opacity 0.5s;
  }
  /* the dotted link between the two avatars */
  .link,
  .half {
    position: absolute;
    top: 50%;
    height: 0;
    border-top: 4px dotted rgb(255 255 255 / 0.25);
  }
  .link {
    left: 6rem;
    right: 6rem;
  }
  .half {
    width: 3.25rem;
  }
  .half.left {
    left: 6rem;
    animation: recoil-left 0.4s ease-out both;
  }
  .half.right {
    right: 6rem;
    animation: recoil-right 0.4s ease-out both;
  }
  .pulse {
    position: absolute;
    top: 50%;
    left: 6rem;
    height: 0.8rem;
    width: 0.8rem;
    margin-top: -0.4rem;
    border-radius: 9999px;
    background: #f47521;
    box-shadow: 0 0 14px 4px rgb(244 117 33 / 0.7);
    animation: travel 1.1s ease-in-out infinite;
  }
  .connecting .you {
    animation: breathe 1.1s ease-in-out infinite alternate;
  }
  .connecting .them {
    animation: breathe 1.1s ease-in-out 0.55s infinite alternate;
  }
  .success .link {
    animation: fade-out 0.2s ease-out both;
  }
  .success .you {
    animation: bump-right 0.45s cubic-bezier(0.3, 1.6, 0.5, 1) both;
  }
  .success .them {
    animation: bump-left 0.45s cubic-bezier(0.3, 1.6, 0.5, 1) both;
  }
  .fail .av {
    filter: grayscale(1);
    opacity: 0.55;
  }
  .fail .you {
    animation: drift-left 0.5s ease-out both;
  }
  .fail .them {
    animation: drift-right 0.5s ease-out both;
  }
  .burst {
    position: absolute;
    left: 50%;
    top: 50%;
    height: 6rem;
    width: 6rem;
    margin: -3rem 0 0 -3rem;
    border-radius: 9999px;
    border: 4px solid #f47521;
    opacity: 0;
    animation: burst 0.7s ease-out 0.3s both;
  }
  .bit {
    position: absolute;
    left: 50%;
    top: 50%;
    height: 0.45rem;
    width: 0.8rem;
    border-radius: 2px;
    opacity: 0;
    animation: confetti 1s cubic-bezier(0.2, 0.7, 0.3, 1) 0.32s both;
  }
  .bit.dot {
    height: 0.6rem;
    width: 0.6rem;
    border-radius: 9999px;
  }
  .badge {
    position: absolute;
    z-index: 2;
    left: 50%;
    bottom: 0.25rem;
    display: grid;
    height: 2.5rem;
    width: 2.5rem;
    margin-left: -1.25rem;
    place-items: center;
    border-radius: 9999px;
    box-shadow: 0 0 0 4px #0a0a0a;
    animation: pop 0.4s cubic-bezier(0.3, 1.8, 0.5, 1) 0.4s both;
  }
  .fail .badge {
    bottom: auto;
    top: 50%;
    margin-top: -1.25rem;
    animation:
      pop 0.35s cubic-bezier(0.3, 1.8, 0.5, 1) 0.15s both,
      shake 0.4s ease-in-out 0.5s;
  }
  @keyframes art-in {
    from {
      opacity: 0;
      transform: translateY(10px);
    }
  }
  @keyframes travel {
    0% {
      transform: translateX(0);
      opacity: 0;
    }
    15%,
    85% {
      opacity: 1;
    }
    100% {
      transform: translateX(calc(8rem - 0.8rem));
      opacity: 0;
    }
  }
  @keyframes breathe {
    to {
      transform: scale(1.05);
    }
  }
  @keyframes fade-out {
    to {
      opacity: 0;
    }
  }
  @keyframes bump-right {
    to {
      transform: translateX(4.25rem);
    }
  }
  @keyframes bump-left {
    to {
      transform: translateX(-4.25rem);
    }
  }
  @keyframes drift-left {
    to {
      transform: translateX(-0.75rem) rotate(-6deg);
    }
  }
  @keyframes drift-right {
    to {
      transform: translateX(0.75rem) rotate(6deg);
    }
  }
  @keyframes recoil-left {
    to {
      transform: translateX(-0.5rem);
    }
  }
  @keyframes recoil-right {
    to {
      transform: translateX(0.5rem);
    }
  }
  @keyframes burst {
    from {
      transform: scale(0.6);
      opacity: 0.9;
    }
    to {
      transform: scale(2.4);
      opacity: 0;
    }
  }
  @keyframes confetti {
    0% {
      transform: translate(-50%, -50%) scale(0.4);
      opacity: 1;
    }
    70% {
      opacity: 1;
    }
    100% {
      transform: translate(calc(-50% + var(--x)), calc(-50% + var(--y))) rotate(var(--r));
      opacity: 0;
    }
  }
  @keyframes pop {
    from {
      transform: scale(0);
    }
  }
  @keyframes shake {
    25% {
      transform: translateX(-5px);
    }
    50% {
      transform: translateX(5px);
    }
    75% {
      transform: translateX(-3px);
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .art,
    .art * {
      animation: none !important;
    }
  }
</style>
