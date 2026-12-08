<script lang="ts">
  export type GlyphButton = 'a' | 'b' | 'x' | 'y' | 'l1' | 'r1' | 'menu'

  let { button, size = 'sm' }: { button: GlyphButton; size?: 'xs' | 'sm' } = $props()

  const META: Record<GlyphButton, { text: string; name: string; round: boolean }> = {
    a: { text: 'A', name: 'A button', round: true },
    b: { text: 'B', name: 'B button', round: true },
    x: { text: 'X', name: 'X button', round: true },
    y: { text: 'Y', name: 'Y button', round: true },
    l1: { text: 'L1', name: 'L1 button', round: false },
    r1: { text: 'R1', name: 'R1 button', round: false },
    menu: { text: '☰', name: 'Menu button', round: false }
  }

  const face = $derived(META[button])
  const dims = $derived(
    size === 'xs'
      ? face.round
        ? 'h-5 min-w-5 text-[11px] rounded-full'
        : 'h-5 min-w-6 px-1.5 text-[10px] rounded-md'
      : face.round
        ? 'h-6 min-w-6 text-xs rounded-full'
        : 'h-6 min-w-7 px-1.5 text-[11px] rounded-md'
  )
</script>

<span
  role="img"
  aria-label={face.name}
  class="inline-grid shrink-0 place-items-center bg-white font-black leading-none text-black shadow-sm {dims}"
>{face.text}</span>
