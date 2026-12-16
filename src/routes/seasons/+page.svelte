<script lang="ts">
  import { onMount, onDestroy, tick } from 'svelte'
  import { page } from '$app/stores'
  import { goto } from '$app/navigation'
  import { authGuard } from '$lib/api/guard'
  import { pageKey, readBackPageState, restorePageView } from '$lib/nav/pageState'
  import ChipPicker from '$lib/ui/ChipPicker.svelte'

  type Chip = { id: string; title: string; image?: string }
  const stateKey = pageKey($page.url)
  let chips: Chip[] = $state([])
  let loading = $state(true)
  let error = $state('')
  let mounted = true
  let scroller: HTMLElement | undefined = $state()
  let cancelRestore: (() => void) | null = null

  onMount(async () => {
    if (!window.cr) {
      loading = false
      error = 'Preload bridge unavailable.'
      return
    }
    const s = await window.cr.auth.status()
    if (!mounted) return
    if (!s.ok || !s.data.authenticated) {
      goto('/login')
      return
    }
    const saved = readBackPageState<{ chips: Chip[] }>(stateKey)
    if (saved?.data?.chips.length) {
      chips = saved.data.chips
      loading = false
      await tick()
      if (!mounted) return
      cancelRestore = restorePageView(() => scroller, saved, () => mounted, 'season-0')
      return
    }
    const res = await window.cr.api.seasons()
    if (!mounted) return
    loading = false
    if (!res.ok) {
      if (authGuard(res)) return
      error = res.error
      return
    }
    chips = res.data
    requestAnimationFrame(() =>
      document.querySelector<HTMLElement>('#app-content [data-focusable]')?.focus()
    )
  })

  onDestroy(() => {
    mounted = false
    cancelRestore?.()
  })
</script>

<ChipPicker
  bind:scroller
  title="Simulcast Seasons"
  {chips}
  {loading}
  {error}
  idPrefix="season"
  href={(c) => `/browse?seasonal_tag=${encodeURIComponent(c.id)}&title=${encodeURIComponent(c.title)}`}
/>
