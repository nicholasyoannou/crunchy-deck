<script lang="ts">
  import { onMount, untrack } from 'svelte'
  import { goto } from '$app/navigation'
  import { page } from '$app/stores'
  import { prefetchHome, clearHome } from '$lib/api/homeStore'
  import { loadPrefs } from '$lib/api/prefsStore'
  import { avatarUrl as AVATAR, loadCurrentProfile, onAvatarError } from '$lib/api/profileStore'
  import OnScreenKeyboard from '$lib/ui/OnScreenKeyboard.svelte'

  let profiles = $state<CrProfile[]>([])
  let maxProfiles = $state(1)
  let phase = $state<'loading' | 'ready' | 'error'>('loading')
  let error = $state('')
  let busy = $state(false)
  let activeIdx = $state(0) // which profile is focused — drives the full-screen wallpaper

  // Screens, as in Crunchyroll's apps: Who's watching? → Create Profile → Choose an avatar. Each is its own
  // history entry (?new / &avatar), so B steps back one screen through the normal back path.
  const view = $derived(
    !$page.url.searchParams.has('new') ? 'pick' : $page.url.searchParams.has('avatar') ? 'avatar' : 'create'
  )
  const canAdd = $derived(profiles.length < maxProfiles)

  // CR serves profile wallpapers from a fixed CDN path (size confirmed against the TV app).
  const WALLPAPER = (w?: string) => (w ? `https://static.crunchyroll.com/assets/wallpaper/1920x400/${w}` : null)
  const label = (p: CrProfile) => p.profile_name || p.username || 'Profile'

  async function choose(p: CrProfile) {
    if (busy) return
    busy = true
    error = ''
    const res = await window.cr.auth.switchProfile(p.profile_id)
    if (!res.ok) {
      error = res.error
      busy = false
      return
    }
    clearHome() // the home feed is profile-specific
    await loadPrefs(true) // set this profile's display-language locale BEFORE warming home (so it localises)
    void loadCurrentProfile()
    prefetchHome() // warm the chosen profile's home while we navigate
    goto('/home')
  }

  // --- adding a profile ---
  let newName = $state('')
  let newAvatar = $state('')
  let avatarSets = $state<{ title: string; avatars: string[] }[] | null>(null) // null = loading
  let creating = $state(false)
  let createError = $state('')
  let focusAfterPick = '' // the tile to focus when back on Who's watching?
  const useOSK = typeof window !== 'undefined' && !window.cr?.steam // Steam's keyboard attaches to the field

  // A random avatar to start with, like the Crunchyroll apps ('' = CR's default one).
  function randomAvatar() {
    const all = (avatarSets ?? []).flatMap((s) => s.avatars)
    return all.length ? all[Math.floor(Math.random() * all.length)] : ''
  }
  function startCreate() {
    newName = `Profile ${profiles.length + 1}`
    newAvatar = randomAvatar()
    createError = ''
    goto(`${$page.url.pathname}${$page.url.search}${$page.url.search ? '&' : '?'}new=1`)
    if (!avatarSets?.length) loadAvatars()
  }
  async function loadAvatars() {
    avatarSets = null
    const res = await window.cr.auth.avatars()
    avatarSets = res.ok ? res.data : []
    if (!newAvatar) newAvatar = randomAvatar()
  }
  function chooseAvatar(id: string) {
    newAvatar = id
    history.back()
  }
  async function create() {
    const name = newName.trim()
    if (creating || !name) return
    creating = true
    createError = ''
    const res = await window.cr.auth.createProfile(name, newAvatar || '0001-cr-white-orange.png') // CR's default
    if (!res.ok) {
      creating = false
      createError = res.error
      return
    }
    await reload()
    creating = false
    const i = profiles.findIndex((p) => p.profile_id === res.data.profile_id)
    focusAfterPick = `profile-${i >= 0 ? i : profiles.length - 1}`
    history.back() // back to Who's watching?, with the new profile in the grid
  }

  async function reload(): Promise<boolean> {
    const res = await window.cr.auth.profiles()
    if (!res.ok) {
      phase = 'error'
      error = res.error
      return false
    }
    profiles = res.data.profiles
    maxProfiles = res.data.maxProfiles
    return true
  }

  // Focus the first thing on each screen when it opens.
  $effect(() => {
    if (phase !== 'ready') return
    const target =
      view === 'avatar'
        ? (newAvatar && document.querySelector<HTMLElement>(`[data-avatar="${CSS.escape(newAvatar)}"]`)?.id) || 'avatar-0-0'
        : view === 'create'
          ? 'new-create'
          : focusAfterPick || `profile-${untrack(() => activeIdx)}`
    focusAfterPick = ''
    requestAnimationFrame(() => document.getElementById(target)?.focus({ preventScroll: view === 'pick' }))
  })

  onMount(async () => {
    if (!window.cr) {
      phase = 'error'
      error = 'Preload bridge unavailable.'
      return
    }
    if (!(await reload())) return
    // A single profile on the way in (sign-in, launch) has nothing to choose: switch to it and go home. Opening
    // this screen on purpose (Settings → Switch profile, ?pick) always shows it, so a profile can be added.
    if (profiles.length === 1 && !$page.url.searchParams.has('pick')) {
      const sw = await window.cr.auth.switchProfile(profiles[0].profile_id)
      if (sw.ok) {
        clearHome()
        await loadPrefs(true)
        prefetchHome()
        goto('/home')
        return
      }
    }
    // start on the account's currently-selected profile so its wallpaper shows first
    const sel = profiles.findIndex((p) => p.is_selected)
    activeIdx = sel >= 0 ? sel : 0
    if (view !== 'pick') {
      newName = `Profile ${profiles.length + 1}`
      loadAvatars()
    }
    phase = 'ready'
  })
</script>

<div class="relative grid h-screen w-full place-items-center overflow-hidden bg-surface">
  <!-- Per-profile wallpaper: all stacked + preloaded, the focused one crossfades in.
       Mirrors CR's profile picker, where the background follows the highlighted user.
       fixed (not absolute) so it's pinned to the viewport — focus nav's scrollIntoView can
       scroll the (overflow-hidden but still programmatically-scrollable) content sideways, and an
       absolute layer would scroll with it, exposing a bare strip. -->
  {#if phase === 'ready' && view === 'pick'}
    <div class="pointer-events-none fixed inset-0">
      {#each profiles as p, i}
        {#if WALLPAPER(p.wallpaper)}
          <img
            src={WALLPAPER(p.wallpaper)}
            alt=""
            class="absolute inset-0 h-full w-full object-cover transition-opacity duration-500 ease-out"
            style="opacity:{i === activeIdx ? 1 : 0}"
          />
        {/if}
      {/each}
      <!-- scrim so the avatars + title stay legible over any wallpaper -->
      <div class="absolute inset-0 bg-surface/55"></div>
      <div class="absolute inset-0 bg-gradient-to-t from-surface via-surface/70 to-surface/30"></div>
    </div>
  {/if}

  {#if phase === 'loading'}
    <div class="h-10 w-10 animate-spin rounded-full border-2 border-white/20 border-t-brand"></div>
  {:else if phase === 'error'}
    <div class="text-center">
      <p class="mb-2 font-bold text-brand">Couldn't load profiles</p>
      <p class="max-w-md text-sm text-white/50">{error}</p>
    </div>
  {:else if view === 'pick'}
    <div class="relative z-10 text-center">
      <h1 class="mb-10 text-3xl font-black text-white/90 drop-shadow-[0_2px_12px_rgba(0,0,0,0.6)]">Who's watching?</h1>
      <div class="flex max-w-4xl flex-wrap items-start justify-center gap-6">
        {#each profiles as p, i}
          <button
            id={`profile-${i}`}
            data-focusable
            data-focus-self
            disabled={busy}
            onclick={() => choose(p)}
            onfocus={() => (activeIdx = i)}
            onmouseenter={() => (activeIdx = i)}
            class="group flex w-32 flex-col items-center gap-2 outline-none disabled:opacity-60"
          >
            <!-- CR avatars are themed square art — let them fill the tile (no blur/shrink). -->
            <div
              class="relative h-32 w-32 overflow-hidden rounded-2xl bg-surface-2 opacity-80 ring-2 ring-white/10 transition duration-150 group-select:opacity-100 group-select:scale-105 group-select:ring-4 group-select:ring-brand"
            >
              <img src={AVATAR(p.avatar)} alt={label(p)} onerror={onAvatarError} class="h-full w-full object-cover" />
            </div>
            <span class="text-base font-bold text-white/60 transition group-select:text-white">{label(p)}</span>
          </button>
        {/each}
        {#if canAdd}
          <button
            id="profile-add"
            data-focusable
            data-focus-self
            disabled={busy}
            onclick={startCreate}
            class="group flex w-32 flex-col items-center gap-2 outline-none disabled:opacity-60"
          >
            <div
              class="grid h-32 w-32 place-items-center rounded-2xl border-2 border-dashed border-white/25 text-5xl font-light text-white/50 transition duration-150 group-select:scale-105 group-select:border-brand group-select:text-white"
            >+</div>
            <span class="text-base font-bold text-white/60 transition group-select:text-white">Add Profile</span>
          </button>
        {/if}
      </div>
      {#if error}<p class="mt-6 text-sm text-brand">{error}</p>{/if}
    </div>
  {:else if view === 'create'}
    <div class="relative z-10 w-full max-w-xl px-6 text-center">
      <h1 class="mb-8 text-3xl font-black">Create Profile</h1>
      <div class="mb-6 flex flex-col items-center gap-3">
        <div class="h-32 w-32 overflow-hidden rounded-2xl bg-surface-2 ring-2 ring-white/10">
          <img src={AVATAR(newAvatar)} alt="Chosen avatar" onerror={onAvatarError} class="h-full w-full object-cover" />
        </div>
        <button
          id="new-avatar"
          data-focusable
          data-focus-self
          onclick={() => goto(`${$page.url.pathname}${$page.url.search}&avatar=1`)}
          class="rounded-full bg-surface-2 px-4 py-1.5 text-sm font-bold text-white/85 outline-none transition select:ring-2 select:ring-brand"
          >Change avatar</button
        >
      </div>
      <label for="new-name" class="mb-2 block text-left text-sm font-semibold text-white/60">Profile name</label>
      <input
        id="new-name"
        data-focusable
        data-focus-self
        maxlength="50"
        bind:value={newName}
        placeholder="Profile name"
        class="w-full rounded-card bg-surface-2 px-4 py-3 text-lg outline-none ring-2 ring-transparent select:ring-brand"
      />
      {#if useOSK}
        <div class="mt-3"><OnScreenKeyboard value={newName} onchange={(v) => (newName = v.slice(0, 50))} /></div>
      {/if}
      {#if createError}<p class="mt-3 text-sm text-brand">{createError}</p>{/if}
      <div class="mt-6 flex justify-center gap-3">
        <button
          id="new-create"
          data-focusable
          data-focus-self
          disabled={creating || !newName.trim()}
          onclick={create}
          class="rounded-lg bg-brand px-7 py-3 font-bold text-black outline-none transition select:ring-4 select:ring-white/40 disabled:opacity-50"
          >{creating ? 'Creating…' : 'Create Profile'}</button
        >
        <button
          id="new-cancel"
          data-focusable
          data-focus-self
          onclick={() => history.back()}
          class="rounded-lg bg-surface-2 px-6 py-3 font-bold text-white/85 outline-none transition select:ring-4 select:ring-white/30"
          >Cancel</button
        >
      </div>
    </div>
  {:else}
    <div class="absolute inset-0 z-10 overflow-y-auto px-10 py-8">
      <h1 class="mb-6 text-2xl font-black">Choose an avatar</h1>
      {#if avatarSets === null}
        <div class="h-10 w-10 animate-spin rounded-full border-2 border-white/20 border-t-brand"></div>
      {:else if avatarSets.length === 0}
        <p class="text-sm text-white/50">Couldn't load avatars. Press B to go back.</p>
      {:else}
        {#each avatarSets as set, si}
          <section class="mb-6">
            <h2 class="mb-2 text-sm font-bold text-white/60">{set.title}</h2>
            <div class="flex flex-wrap gap-3">
              {#each set.avatars as a, ai}
                <button
                  id={`avatar-${si}-${ai}`}
                  data-avatar={a}
                  data-focusable
                  data-focus-self
                  onclick={() => chooseAvatar(a)}
                  aria-label={`${set.title} avatar ${ai + 1}`}
                  class="group outline-none"
                >
                  <img
                    src={AVATAR(a)}
                    alt=""
                    loading="lazy"
                    class="h-20 w-20 rounded-xl object-cover ring-2 transition duration-150 group-select:scale-110 group-select:ring-4 group-select:ring-brand {a ===
                    newAvatar
                      ? 'ring-brand'
                      : 'ring-transparent'}"
                  />
                </button>
              {/each}
            </div>
          </section>
        {/each}
      {/if}
    </div>
  {/if}

  {#if busy}
    <div class="absolute inset-0 z-20 grid place-items-center bg-surface/70">
      <div class="h-10 w-10 animate-spin rounded-full border-2 border-white/20 border-t-brand"></div>
    </div>
  {/if}
</div>
