<script lang="ts" module>
  export type PlayerOption = { key: string; label: string; selected: boolean; pick: () => void }
  export type PlayerOptionSection = {
    key: string
    label: string
    icon: string
    value: string
    options: PlayerOption[]
    note?: string
  }
  export type PlayerOptionAction = {
    key: string
    label: string
    icon: string
    value?: string
    pick: () => void
  }
</script>

<script lang="ts">
  import { fade, fly } from 'svelte/transition'
  import { cubicOut } from 'svelte/easing'
  import Icon from './Icon.svelte'
  import ButtonGlyph from './ButtonGlyph.svelte'

  // The players' ☰ side menu, in the same drawer as the episode/series options: a row per setting with what's on
  // now; A opens its choices and A again picks one. B steps back, then closes (the player routes B here as
  // cr:closemenu and sets `view` back to 'main').
  let {
    eyebrow,
    title,
    sections,
    actions = [],
    view = $bindable('main'),
    onclose
  }: {
    eyebrow: string
    title: string
    sections: PlayerOptionSection[]
    actions?: PlayerOptionAction[]
    view?: string
    onclose: () => void
  } = $props()

  const current = $derived(sections.find((s) => s.key === view) ?? null)

  // Focus follows the view: the chosen option when a setting opens, that setting's row again on the way back.
  let lastSection = ''
  $effect(() => {
    const v = view
    requestAnimationFrame(() => {
      const panel = document.getElementById('pl-menu')
      const target =
        v === 'main'
          ? (document.getElementById(`plo-sec-${lastSection}`) ?? panel?.querySelector<HTMLElement>('[data-focusable]'))
          : (panel?.querySelector<HTMLElement>('[data-selected]') ?? panel?.querySelector<HTMLElement>('[data-focusable]'))
      target?.focus()
      if (v !== 'main') lastSection = v
    })
  })

  const rowCls =
    'group flex min-h-[52px] w-full items-center gap-3.5 rounded-lg px-3.5 py-2.5 text-left text-[15px] font-bold text-white/85 outline-none focus:outline-none focus-visible:outline-none transition-colors duration-100 select:bg-white/[0.12] select:text-white'
</script>

<div class="fixed inset-0 z-[58] flex justify-end" transition:fade={{ duration: 150 }}>
  <button
    type="button"
    tabindex="-1"
    aria-label="Close options"
    onclick={onclose}
    class="flex-1 cursor-default bg-black/60 backdrop-blur-[2px]"
  ></button>

  <aside
    id="pl-menu"
    class="flex h-full w-[420px] max-w-[92vw] flex-col bg-[#141519] shadow-2xl"
    transition:fly={{ x: 420, duration: 180, easing: cubicOut }}
  >
    <div class="px-6 pb-3 pt-8">
      <div class="mb-1 text-xs font-bold uppercase tracking-wider text-brand">{current ? current.label : eyebrow}</div>
      <div class="line-clamp-2 text-xl font-bold leading-snug text-white">{title}</div>
    </div>

    <div class="min-h-0 flex-1 overflow-y-auto px-3 pb-3">
      {#if current}
        {#each current.options as o (o.key)}
          <button
            id={`plo-opt-${o.key}`}
            data-focusable
            data-focus-self
            data-selected={o.selected || undefined}
            onclick={o.pick}
            class={rowCls}
          >
            <span class="min-w-0 flex-1 truncate {o.selected ? 'text-brand' : ''}">{o.label}</span>
            {#if o.selected}<span class="text-brand"><Icon name="check" size={18} /></span>{/if}
          </button>
        {/each}
        {#if current.note}<p class="px-3.5 pb-1 pt-2 text-xs text-white/45">{current.note}</p>{/if}
        <button id="plo-back" data-focusable data-focus-self onclick={() => (view = 'main')} class={rowCls}>
          <span class="text-white/70 transition group-select:text-brand"><Icon name="chevron-left" /></span>
          <span>Back</span>
        </button>
      {:else}
        {#each sections as sec (sec.key)}
          <button id={`plo-sec-${sec.key}`} data-focusable data-focus-self onclick={() => (view = sec.key)} class={rowCls}>
            <span class="text-white/70 transition group-select:text-brand"><Icon name={sec.icon} /></span>
            <span class="min-w-0 flex-1">{sec.label}</span>
            <span class="max-w-[45%] truncate text-sm font-semibold text-white/55">{sec.value}</span>
            <span class="text-white/40"><Icon name="chevron-right" size={16} /></span>
          </button>
        {/each}
        {#if actions.length}
          <div class="mt-2 border-t border-white/10 pt-2">
            {#each actions as act (act.key)}
              <button id={`plo-act-${act.key}`} data-focusable data-focus-self onclick={act.pick} class={rowCls}>
                <span class="text-white/70 transition group-select:text-brand"><Icon name={act.icon} /></span>
                <span class="min-w-0 flex-1">{act.label}</span>
                {#if act.value}<span class="max-w-[45%] truncate text-sm font-semibold text-white/55">{act.value}</span>{/if}
              </button>
            {/each}
          </div>
        {/if}
      {/if}
    </div>

    <div class="flex items-center gap-5 border-t border-white/10 px-6 py-3.5 text-sm font-medium text-white/60">
      <span class="inline-flex items-center gap-2"><ButtonGlyph button="a" size="xs" /> Select</span>
      <span class="inline-flex items-center gap-2"><ButtonGlyph button="b" size="xs" /> {current ? 'Back' : 'Close'}</span>
    </div>
  </aside>
</div>
