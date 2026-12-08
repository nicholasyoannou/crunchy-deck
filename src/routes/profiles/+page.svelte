<script lang="ts">
  import { onMount, onDestroy, untrack } from 'svelte'
  import { goto } from '$app/navigation'
  import { page } from '$app/stores'
  import { prefetchHome, clearHome } from '$lib/api/homeStore'
  import { loadPrefs } from '$lib/api/prefsStore'
  import { avatarUrl as AVATAR, loadCurrentProfile, onAvatarError } from '$lib/api/profileStore'
  import OnScreenKeyboard from '$lib/ui/OnScreenKeyboard.svelte'
  import { openInfoSheet } from '$lib/ui/episodeOptions'

  let profiles = $state<CrProfile[]>([])
  let maxProfiles = $state(1)
  let phase = $state<'loading' | 'ready' | 'error'>('loading')
  let error = $state('')
  let busy = $state(false)
  let activeIdx = $state(0) // which profile is focused — drives the full-screen wallpaper

  // Screens, as in Crunchyroll's apps: Who's watching? → Create/Edit Profile → Choose avatar / background.
  // Each screen is its own history entry (?new / ?edit=<id> / &avatar=1 / &wallpaper=1), so B steps back cleanly.
  const editId = $derived($page.url.searchParams.get('edit') ?? '')
  const isNew = $derived($page.url.searchParams.has('new'))
  const isEdit = $derived(!!editId)
  const view = $derived<'pick' | 'create' | 'edit' | 'avatar' | 'wallpaper'>(
    !isNew && !isEdit
      ? 'pick'
      : $page.url.searchParams.has('avatar')
        ? 'avatar'
        : $page.url.searchParams.has('wallpaper')
          ? 'wallpaper'
          : isEdit
            ? 'edit'
            : 'create'
  )
  const canAdd = $derived(profiles.length < maxProfiles)
  const editingProfile = $derived(profiles.find((p) => p.profile_id === editId) ?? null)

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

  // --- creating & editing a profile (shared avatar + wallpaper catalogues) ---
  let formName = $state('')
  let formAvatar = $state('')
  let formWallpaper = $state('')
  let formTeen = $state(false)
  let previewWallpaper = $state<string | null>(null) // live preview while browsing wallpaper grid
  let avatarSets = $state<{ title: string; avatars: string[] }[] | null>(null) // null = loading
  let wallpaperSets = $state<{ title: string; wallpapers: string[] }[] | null>(null) // null = loading
  let saving = $state(false)
  let formError = $state('')
  let deleteArmed = $state(false)
  let deleting = $state(false)
  let focusAfterPick = '' // the tile to focus when back on Who's watching?
  const useOSK = typeof window !== 'undefined' && !window.cr?.steam // Steam's keyboard attaches to the field

  const activeFormWallpaper = $derived(previewWallpaper !== null ? previewWallpaper : formWallpaper)

  // A random avatar to start with, like the Crunchyroll apps ('' = CR's default one).
  function randomAvatar() {
    const all = (avatarSets ?? []).flatMap((s) => s.avatars)
    return all.length ? all[Math.floor(Math.random() * all.length)] : ''
  }

  // New profiles get a random background too, as Crunchyroll's apps always send one ('' = none).
  function randomWallpaper() {
    const all = (wallpaperSets ?? []).flatMap((s) => s.wallpapers)
    return all.length ? all[Math.floor(Math.random() * all.length)] : ''
  }

  function startCreate() {
    formName = `Profile ${profiles.length + 1}`
    formAvatar = randomAvatar()
    formWallpaper = randomWallpaper()
    formTeen = false
    previewWallpaper = null
    formError = ''
    deleteArmed = false
    goto(`${$page.url.pathname}${$page.url.search}${$page.url.search ? '&' : '?'}new=1`)
    if (!avatarSets?.length) void loadAvatars().then(() => (formAvatar ||= randomAvatar()))
    if (!wallpaperSets?.length) void loadWallpapers().then(() => (formWallpaper ||= randomWallpaper()))
  }

  // "?" beside Teen profile: Crunchyroll's ratings guide as a QR code in the side panel, for a parent's phone.
  function openRatingsHelp() {
    openInfoSheet(
      {
        eyebrow: 'Content ratings',
        title: 'What can a teen profile watch?',
        text: "Scan with your phone to read Crunchyroll's guide to content ratings and restrictions. A teen profile only plays titles rated 14+ or lower, and the limit can be changed in your Crunchyroll account.",
        url: 'https://help.crunchyroll.com/article/understanding-content-ratings-and-restrictions'
      },
      'new-teen-help'
    )
  }

  function startEdit(p: CrProfile) {
    formName = p.profile_name || p.username || ''
    formAvatar = p.avatar || ''
    formWallpaper = p.wallpaper || ''
    previewWallpaper = null
    formError = ''
    deleteArmed = false
    const idx = profiles.findIndex((x) => x.profile_id === p.profile_id)
    if (idx >= 0) {
      activeIdx = idx
      focusAfterPick = `profile-${idx}`
    }
    const base = $page.url.search ? `${$page.url.pathname}${$page.url.search}&` : `${$page.url.pathname}?`
    goto(`${base}edit=${encodeURIComponent(p.profile_id)}`)
    if (!avatarSets?.length) void loadAvatars()
  }

  function openAvatarPicker() {
    if (!avatarSets?.length) void loadAvatars()
    goto(`${$page.url.pathname}${$page.url.search}&avatar=1`)
  }

  function openWallpaperPicker() {
    previewWallpaper = formWallpaper
    if (!wallpaperSets?.length) void loadWallpapers()
    goto(`${$page.url.pathname}${$page.url.search}&wallpaper=1`)
  }

  async function loadAvatars() {
    avatarSets = null
    const res = await window.cr.auth.avatars()
    avatarSets = res.ok ? res.data : []
    if (isNew && !formAvatar) formAvatar = randomAvatar()
  }

  async function loadWallpapers() {
    wallpaperSets = null
    const res = await window.cr.auth.wallpapers()
    wallpaperSets = res.ok ? res.data : []
  }

  function chooseAvatar(id: string) {
    formAvatar = id
    history.back()
  }

  function chooseWallpaper(id: string) {
    formWallpaper = id
    previewWallpaper = null
    history.back()
  }

  async function submitCreate() {
    const name = formName.trim()
    if (saving || !name) return
    saving = true
    formError = ''
    const res = await window.cr.auth.createProfile(
      name,
      formAvatar || '0001-cr-white-orange.png',
      formWallpaper || undefined,
      formTeen
    )
    if (!res.ok) {
      saving = false
      formError = res.error
      return
    }
    await reload()
    saving = false
    const i = profiles.findIndex((p) => p.profile_id === res.data.profile_id)
    focusAfterPick = `profile-${i >= 0 ? i : profiles.length - 1}`
    history.back() // back to Who's watching?, with the new profile in the grid
  }

  async function submitEdit() {
    const name = formName.trim()
    if (!editId || saving || !name) return
    saving = true
    formError = ''
    const patch: { profile_name?: string; avatar?: string; wallpaper?: string } = {
      profile_name: name,
      avatar: formAvatar || '0001-cr-white-orange.png',
      wallpaper: formWallpaper
    }
    const res = await window.cr.auth.updateProfile(editId, patch)
    if (!res.ok) {
      saving = false
      formError = res.error
      return
    }
    await reload()
    void loadCurrentProfile()
    saving = false
    const i = profiles.findIndex((p) => p.profile_id === editId)
    focusAfterPick = `profile-${i >= 0 ? i : 0}`
    history.back()
  }

  async function confirmDeleteProfile() {
    if (!editId || deleting) return
    if (!deleteArmed) {
      deleteArmed = true
      return
    }
    deleting = true
    formError = ''
    const res = await window.cr.auth.deleteProfile(editId)
    deleting = false
    deleteArmed = false
    if (!res.ok) {
      formError = res.error
      return
    }
    await reload()
    activeIdx = Math.min(activeIdx, Math.max(0, profiles.length - 1))
    focusAfterPick = `profile-${activeIdx}`
    history.back()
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

  function onProfileOptionsEvent(e: Event) {
    if (view !== 'pick' || busy) return
    const id = (e as CustomEvent<{ profileId?: string }>).detail?.profileId
    const target = (id ? profiles.find((p) => p.profile_id === id) : null) ?? profiles[activeIdx]
    if (target) startEdit(target)
  }

  // Clear live wallpaper preview whenever leaving the wallpaper picker.
  $effect(() => {
    if (view !== 'wallpaper') previewWallpaper = null
  })

  // Focus the first thing on each screen when it opens.
  $effect(() => {
    if (phase !== 'ready') return
    const target =
      view === 'avatar'
        ? (formAvatar && document.querySelector<HTMLElement>(`[data-avatar="${CSS.escape(formAvatar)}"]`)?.id) || 'avatar-0-0'
        : view === 'wallpaper'
          ? (formWallpaper && document.querySelector<HTMLElement>(`[data-wallpaper="${CSS.escape(formWallpaper)}"]`)?.id) ||
            'wallpaper-none'
          : view === 'create'
            ? 'new-create'
            : view === 'edit'
              ? 'edit-save'
              : focusAfterPick || `profile-${untrack(() => activeIdx)}`
    focusAfterPick = ''
    requestAnimationFrame(() => document.getElementById(target)?.focus({ preventScroll: view === 'pick' }))
  })

  onMount(async () => {
    window.addEventListener('cr:profile-options', onProfileOptionsEvent)
    if (!window.cr) {
      phase = 'error'
      error = 'Preload bridge unavailable.'
      return
    }
    if (!(await reload())) return
    // A single profile on the way in (sign-in, launch) has nothing to choose: switch to it and go home. Opening
    // this screen on purpose (Settings → Switch profile, ?pick) always shows it, so a profile can be added/edited.
    if (profiles.length === 1 && !$page.url.searchParams.has('pick') && !isNew && !isEdit) {
      const sw = await window.cr.auth.switchProfile(profiles[0].profile_id)
      if (sw.ok) {
        clearHome()
        await loadPrefs(true)
        void loadCurrentProfile()
        prefetchHome()
        goto('/home')
        return
      }
    }
    // start on the account's currently-selected profile so its wallpaper shows first
    const sel = profiles.findIndex((p) => p.is_selected)
    activeIdx = sel >= 0 ? sel : 0
    if (isNew) {
      formName = `Profile ${profiles.length + 1}`
      void loadAvatars()
    } else if (isEdit && editingProfile) {
      formName = editingProfile.profile_name || editingProfile.username || ''
      formAvatar = editingProfile.avatar || ''
      formWallpaper = editingProfile.wallpaper || ''
      void loadAvatars()
    }
    if (view === 'wallpaper') void loadWallpapers()
    phase = 'ready'
  })

  onDestroy(() => {
    window.removeEventListener('cr:profile-options', onProfileOptionsEvent)
  })
</script>

<div class="relative grid h-screen w-full place-items-center overflow-hidden bg-surface">
  <!-- Per-profile wallpaper: all stacked + preloaded on pick, or live preview on create/edit/wallpaper picker.
       fixed (not absolute) so focus scrollIntoView never exposes a bare strip. -->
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
      <div class="absolute inset-0 bg-surface/55"></div>
      <div class="absolute inset-0 bg-gradient-to-t from-surface via-surface/70 to-surface/30"></div>
    </div>
  {:else if phase === 'ready' && (view === 'create' || view === 'edit' || view === 'wallpaper') && WALLPAPER(activeFormWallpaper)}
    <div class="pointer-events-none fixed inset-0">
      <img
        src={WALLPAPER(activeFormWallpaper)}
        alt=""
        class="absolute inset-0 h-full w-full object-cover transition-opacity duration-300 ease-out"
      />
      <div class="absolute inset-0 bg-surface/65"></div>
      <div class="absolute inset-0 bg-gradient-to-t from-surface via-surface/80 to-surface/40"></div>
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
            data-profile-options={p.profile_id}
            disabled={busy}
            onclick={() => choose(p)}
            oncontextmenu={(e) => {
              e.preventDefault()
              startEdit(p)
            }}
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
  {:else if view === 'create' || view === 'edit'}
    <div class="relative z-10 w-full max-w-xl px-6 text-center">
      <h1 class="mb-6 text-3xl font-black">{view === 'edit' ? 'Edit Profile' : 'Create Profile'}</h1>

      <div class="mb-6 flex flex-wrap items-center justify-center gap-6">
        <!-- Avatar preview + button -->
        <div class="flex flex-col items-center gap-2.5">
          <div class="h-28 w-28 overflow-hidden rounded-2xl bg-surface-2 ring-2 ring-white/15">
            <img src={AVATAR(formAvatar)} alt="Chosen avatar" onerror={onAvatarError} class="h-full w-full object-cover" />
          </div>
          <button
            id={view === 'edit' ? 'edit-avatar' : 'new-avatar'}
            data-focusable
            data-focus-self
            onclick={openAvatarPicker}
            class="rounded-full bg-surface-2 px-4 py-1.5 text-sm font-bold text-white/85 outline-none transition select:ring-2 select:ring-brand"
            >Change avatar</button
          >
        </div>

        <!-- Background wallpaper preview + button -->
        <div class="flex flex-col items-center gap-2.5">
          <div class="relative h-28 w-52 overflow-hidden rounded-2xl bg-surface-2 ring-2 ring-white/15">
            {#if WALLPAPER(formWallpaper)}
              <img src={WALLPAPER(formWallpaper)} alt="Chosen background" class="h-full w-full object-cover" />
            {:else}
              <div class="grid h-full w-full place-items-center text-xs font-semibold text-white/40">
                Default dark background
              </div>
            {/if}
          </div>
          <button
            id={view === 'edit' ? 'edit-wallpaper' : 'new-wallpaper'}
            data-focusable
            data-focus-self
            onclick={openWallpaperPicker}
            class="rounded-full bg-surface-2 px-4 py-1.5 text-sm font-bold text-white/85 outline-none transition select:ring-2 select:ring-brand"
            >Change background</button
          >
        </div>
      </div>

      <label for={view === 'edit' ? 'edit-name' : 'new-name'} class="mb-2 block text-left text-sm font-semibold text-white/60">
        Profile name
      </label>
      <input
        id={view === 'edit' ? 'edit-name' : 'new-name'}
        data-focusable
        data-focus-self
        maxlength="50"
        bind:value={formName}
        placeholder="Profile name"
        class="w-full rounded-card bg-surface-2 px-4 py-3 text-lg outline-none ring-2 ring-transparent select:ring-brand"
      />
      {#if useOSK}
        <div class="mt-3"><OnScreenKeyboard value={formName} onchange={(v) => (formName = v.slice(0, 50))} /></div>
      {/if}
      {#if view === 'create'}
        <div class="mt-4 flex items-stretch gap-2">
          <button
            id="new-teen"
            data-focusable
            data-focus-self
            role="switch"
            aria-checked={formTeen}
            onclick={() => (formTeen = !formTeen)}
            class="flex min-w-0 flex-1 items-center justify-between gap-4 rounded-card bg-surface-2 px-4 py-3 text-left outline-none transition select:ring-2 select:ring-brand"
          >
            <span class="min-w-0">
              <span class="block font-bold text-white/90">Teen profile</span>
              <span class="block text-xs text-white/50">Only titles rated 14+ or lower. The limit can be changed later.</span>
            </span>
            <span class="relative h-6 w-11 shrink-0 rounded-full transition-colors {formTeen ? 'bg-brand' : 'bg-surface-3'}">
              <span class="absolute top-0.5 h-5 w-5 rounded-full bg-white transition-all {formTeen ? 'left-[1.375rem]' : 'left-0.5'}"></span>
            </span>
          </button>
          <button
            id="new-teen-help"
            data-focusable
            data-focus-self
            aria-label="About content ratings"
            onclick={openRatingsHelp}
            class="w-12 shrink-0 rounded-card bg-surface-2 text-lg font-black text-white/80 outline-none transition select:ring-2 select:ring-brand"
            >?</button
          >
        </div>
      {/if}
      {#if formError}<p class="mt-3 text-sm text-brand">{formError}</p>{/if}

      <div class="mt-6 flex flex-wrap justify-center gap-3">
        {#if view === 'create'}
          <button
            id="new-create"
            data-focusable
            data-focus-self
            disabled={saving || !formName.trim()}
            onclick={submitCreate}
            class="rounded-lg bg-brand px-7 py-3 font-bold text-black outline-none transition select:ring-4 select:ring-white/40 disabled:opacity-50"
            >{saving ? 'Creating…' : 'Create Profile'}</button
          >
          <button
            id="new-cancel"
            data-focusable
            data-focus-self
            onclick={() => history.back()}
            class="rounded-lg bg-surface-2 px-6 py-3 font-bold text-white/85 outline-none transition select:ring-4 select:ring-white/30"
            >Cancel</button
          >
        {:else}
          <button
            id="edit-save"
            data-focusable
            data-focus-self
            disabled={saving || !formName.trim()}
            onclick={submitEdit}
            class="rounded-lg bg-brand px-7 py-3 font-bold text-black outline-none transition select:ring-4 select:ring-white/40 disabled:opacity-50"
            >{saving ? 'Saving…' : 'Save Changes'}</button
          >
          <button
            id="edit-cancel"
            data-focusable
            data-focus-self
            onclick={() => history.back()}
            class="rounded-lg bg-surface-2 px-6 py-3 font-bold text-white/85 outline-none transition select:ring-4 select:ring-white/30"
            >Cancel</button
          >
          {#if editingProfile && !editingProfile.is_primary && profiles.length > 1}
            <button
              id="edit-delete"
              data-focusable
              data-focus-self
              disabled={deleting}
              onclick={confirmDeleteProfile}
              onblur={() => (deleteArmed = false)}
              class="rounded-lg px-5 py-3 font-bold outline-none transition select:ring-4 select:ring-white/30 disabled:opacity-50 {deleteArmed
                ? 'bg-red-600 text-white'
                : 'bg-surface-2 text-red-300/90 select:bg-red-600/25'}"
              >{deleting ? 'Deleting…' : deleteArmed ? 'Press again to delete' : 'Delete Profile'}</button
            >
          {/if}
        {/if}
      </div>
    </div>
  {:else if view === 'avatar'}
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
                    formAvatar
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
  {:else}
    <!-- Wallpaper picker (with live full-screen preview on focus/hover) -->
    <div class="absolute inset-0 z-10 overflow-y-auto px-10 py-8">
      <h1 class="mb-6 text-2xl font-black">Choose a background</h1>

      <div class="mb-6">
        <button
          id="wallpaper-none"
          data-wallpaper=""
          data-focusable
          data-focus-self
          onclick={() => chooseWallpaper('')}
          onfocus={() => (previewWallpaper = '')}
          onmouseenter={() => (previewWallpaper = '')}
          class="flex h-20 w-64 items-center justify-center rounded-xl bg-surface-2 text-sm font-bold text-white/75 ring-2 outline-none transition duration-150 select:scale-105 select:text-white select:ring-4 select:ring-brand {!formWallpaper
            ? 'ring-brand'
            : 'ring-white/15'}"
        >
          None (default dark)
        </button>
      </div>

      {#if wallpaperSets === null}
        <div class="h-10 w-10 animate-spin rounded-full border-2 border-white/20 border-t-brand"></div>
      {:else if wallpaperSets.length === 0}
        <p class="text-sm text-white/50">Couldn't load backgrounds. Press B to go back.</p>
      {:else}
        {#each wallpaperSets as set, si}
          <section class="mb-6">
            <h2 class="mb-2 text-sm font-bold text-white/60">{set.title}</h2>
            <div class="grid grid-cols-2 gap-3 lg:grid-cols-3">
              {#each set.wallpapers as w, wi}
                <button
                  id={`wallpaper-${si}-${wi}`}
                  data-wallpaper={w}
                  data-focusable
                  data-focus-self
                  onclick={() => chooseWallpaper(w)}
                  onfocus={() => (previewWallpaper = w)}
                  onmouseenter={() => (previewWallpaper = w)}
                  aria-label={`${set.title} background ${wi + 1}`}
                  class="group overflow-hidden rounded-xl bg-surface-2 ring-2 outline-none transition duration-150 select:scale-[1.03] select:ring-4 select:ring-brand {w ===
                  formWallpaper
                    ? 'ring-brand'
                    : 'ring-transparent'}"
                >
                  <img src={WALLPAPER(w)} alt="" loading="lazy" class="aspect-[16/5] w-full object-cover" />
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
