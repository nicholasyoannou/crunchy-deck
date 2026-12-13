<script lang="ts">
  import { onMount, onDestroy, untrack } from 'svelte'
  import { goto } from '$app/navigation'
  import { page } from '$app/stores'
  import { prefetchHome, clearHome } from '$lib/api/homeStore'
  import { loadPrefs } from '$lib/api/prefsStore'
  import { avatarUrl as AVATAR, loadCurrentProfile, setCurrentProfile, onAvatarError } from '$lib/api/profileStore'
  import OnScreenKeyboard from '$lib/ui/OnScreenKeyboard.svelte'
  import PinPad from '$lib/ui/PinPad.svelte'
  import Icon from '$lib/ui/Icon.svelte'
  import { openInfoSheet } from '$lib/ui/episodeOptions'

  let profiles = $state<CrProfile[]>([])
  let maxProfiles = $state(1)
  let tierMaxProfiles = $state(1)
  let phase = $state<'loading' | 'ready' | 'error'>('loading')
  let error = $state('')
  let busy = $state(false)
  let activeIdx = $state(0) // which profile is focused — drives the full-screen wallpaper

  // Screens, as in Crunchyroll's apps: Who's watching? → PIN unlock / Create / Edit Profile → Choose avatar / background / Manage PIN.
  // Each screen is its own history entry (?pin=<id> / ?new / ?edit=<id> / &avatar=1 / &wallpaper=1 / &managepin=1), so B steps back cleanly.
  const editId = $derived($page.url.searchParams.get('edit') ?? '')
  const pinId = $derived($page.url.searchParams.get('pin') ?? '')
  const pinIntent = $derived<'switch' | 'edit'>($page.url.searchParams.get('intent') === 'edit' ? 'edit' : 'switch')
  const isNew = $derived($page.url.searchParams.has('new'))
  const isEdit = $derived(!!editId)
  const isPin = $derived(!!pinId)
  const isForgotPin = $derived(isPin && $page.url.searchParams.has('forgot'))
  const view = $derived<'pick' | 'pin' | 'forgotpin' | 'create' | 'edit' | 'avatar' | 'wallpaper' | 'managepin'>(
    isForgotPin
      ? 'forgotpin'
      : isPin
        ? 'pin'
        : !isNew && !isEdit
          ? 'pick'
          : $page.url.searchParams.has('avatar')
            ? 'avatar'
            : $page.url.searchParams.has('wallpaper')
              ? 'wallpaper'
              : isEdit && $page.url.searchParams.has('managepin')
                ? 'managepin'
                : isEdit
                  ? 'edit'
                  : 'create'
  )
  const canAdd = $derived(profiles.length < maxProfiles)
  const editingProfile = $derived(profiles.find((p) => p.profile_id === editId) ?? null)
  const pinProfile = $derived(profiles.find((p) => p.profile_id === pinId) ?? null)
  const pinTargetId = $derived(view === 'forgotpin' ? pinId : editId)
  const pinTargetProfile = $derived(view === 'forgotpin' ? pinProfile : editingProfile)

  // CR serves profile wallpapers from a fixed CDN path (size confirmed against the TV app).
  const WALLPAPER = (w?: string) => (w ? `https://static.crunchyroll.com/assets/wallpaper/1920x400/${w}` : null)
  const label = (p: CrProfile) => p.profile_name || p.username || 'Profile'

  function buildUrl(updates: Record<string, string | null>): string {
    const next = new URLSearchParams($page.url.searchParams)
    for (const [k, v] of Object.entries(updates)) {
      if (v === null) next.delete(k)
      else next.set(k, v)
    }
    const qs = next.toString()
    return qs ? `${$page.url.pathname}?${qs}` : $page.url.pathname
  }

  function openPinPrompt(p: CrProfile, intent: 'switch' | 'edit') {
    const idx = profiles.findIndex((x) => x.profile_id === p.profile_id)
    if (idx >= 0) {
      activeIdx = idx
      focusAfterPick = `profile-${idx}`
    }
    pinError = ''
    pinBusy = false
    pinResetKey += 1
    goto(
      buildUrl({
        new: null,
        edit: null,
        avatar: null,
        wallpaper: null,
        managepin: null,
        pin: p.profile_id,
        intent: intent === 'edit' ? 'edit' : null
      })
    )
  }

  // Without premium (lapsed or on hold) CR marks profiles past tier_max_profiles can_switch:false and refuses the
  // switch even with the right PIN. Say why with Crunchyroll's own wording, as its web/app pickers do.
  const MEMBERSHIP_URL = 'https://www.crunchyroll.com/account/membership'
  let onHold: boolean | null | undefined // undefined = not asked yet
  async function showPremiumBlocked(kind: 'profile' | 'add', returnFocusId: string) {
    if (onHold === undefined) {
      const r = await window.cr.account.onHold()
      onHold = r.ok ? r.data : null
    }
    const what = kind === 'add' ? 'create profiles' : 'continue using all your profiles'
    openInfoSheet(
      onHold
        ? {
            eyebrow: 'Premium on hold',
            title: 'Your subscription is on hold',
            text: `To ${what}, log in with your main profile and update your payment info. Scan to open your membership on your phone.`,
            url: MEMBERSHIP_URL
          }
        : kind === 'add'
          ? {
              eyebrow: 'Premium',
              title: 'Get More With a Premium Membership',
              text: 'Create more profiles by upgrading your membership. Scan to upgrade on your phone.',
              url: MEMBERSHIP_URL
            }
          : {
              eyebrow: 'Premium',
              title: 'Continue Using All Your Profiles by Resubscribing',
              text: 'This profile needs a Crunchyroll Premium membership. Scan to resubscribe on your phone.',
              url: MEMBERSHIP_URL
            },
      returnFocusId
    )
  }

  async function choose(p: CrProfile) {
    if (busy) return
    if (p.can_switch === false) {
      await showPremiumBlocked('profile', `profile-${profiles.indexOf(p)}`)
      return
    }
    if (p.is_pin_protected) {
      openPinPrompt(p, 'switch')
      return
    }
    busy = true
    error = ''
    const res = await window.cr.auth.switchProfile(p.profile_id)
    if (!res.ok) {
      error = res.error
      busy = false
      return
    }
    clearHome() // the home feed is profile-specific
    setCurrentProfile(p)
    await loadPrefs(true) // set this profile's display-language locale BEFORE warming home (so it localises)
    prefetchHome() // warm the chosen profile's home while we navigate
    goto('/home')
  }

  // --- PIN unlock & management state ---
  let pinError = $state('')
  let pinBusy = $state(false)
  let pinResetKey = $state(0)
  let editPassToken = $state('')
  let pinStatusMsg = $state('')

  let manageStep = $state<'password' | 'choose' | 'new-pin' | 'confirm-pin'>('password')
  let accountPassword = $state('')
  let pwdPassToken = $state('')
  let pendingPin = $state('')
  let manageBusy = $state(false)
  let manageError = $state('')
  let manageResetKey = $state(0)
  let removeArmed = $state(false)

  async function submitProfilePin(pin: string) {
    if (!pinId || pinBusy) return
    pinBusy = true
    pinError = ''
    const pt = await window.cr.auth.obtainPassToken('profile_pin', pin, pinId)
    if (!pt.ok) {
      pinBusy = false
      pinError = pt.error
      pinResetKey += 1
      return
    }
    if (pinIntent === 'edit') {
      const target = pinProfile
      editPassToken = pt.data
      if (target) {
        formName = target.profile_name || target.username || ''
        formAvatar = target.avatar || ''
        formWallpaper = target.wallpaper || ''
      }
      previewWallpaper = null
      formError = ''
      pinStatusMsg = ''
      deleteArmed = false
      pinBusy = false
      // Replace ?pin=<id>&intent=edit with ?edit=<id> so B from Edit Profile goes back to Who's watching?
      goto(buildUrl({ pin: null, intent: null, edit: pinId }), { replaceState: true })
      if (!avatarSets?.length) void loadAvatars()
      return
    }
    const sw = await window.cr.auth.switchProfile(pinId, pt.data)
    if (!sw.ok) {
      pinBusy = false
      pinError = sw.error
      pinResetKey += 1
      return
    }
    clearHome()
    if (pinProfile) setCurrentProfile(pinProfile)
    else void loadCurrentProfile(true)
    await loadPrefs(true)
    prefetchHome()
    goto('/home')
  }

  function openManagePin() {
    manageStep = 'password'
    accountPassword = ''
    pwdPassToken = ''
    pendingPin = ''
    manageBusy = false
    manageError = ''
    removeArmed = false
    editingAccountPwd = false
    pinStatusMsg = ''
    goto(buildUrl({ managepin: '1' }))
  }

  function startForgotPin() {
    manageStep = 'password'
    accountPassword = ''
    pwdPassToken = ''
    pendingPin = ''
    manageBusy = false
    manageError = ''
    removeArmed = false
    editingAccountPwd = false
    pinStatusMsg = ''
    goto(buildUrl({ forgot: '1' }))
  }

  async function submitAccountPassword() {
    if (manageBusy) return
    if (!accountPassword) {
      if (useOSK) document.getElementById('pin-account-password')?.focus()
      else beginEditAccountPwd()
      return
    }
    editingAccountPwd = false
    manageBusy = true
    manageError = ''
    const res = await window.cr.auth.obtainPassToken('password', accountPassword)
    manageBusy = false
    if (!res.ok) {
      manageError = res.error
      return
    }
    pwdPassToken = res.data
    accountPassword = ''
    manageError = ''
    if (view === 'forgotpin' || pinTargetProfile?.is_pin_protected) {
      manageStep = 'choose'
    } else {
      manageStep = 'new-pin'
      manageResetKey += 1
    }
  }

  function startChangePin() {
    manageError = ''
    pendingPin = ''
    removeArmed = false
    manageStep = 'new-pin'
    manageResetKey += 1
  }

  async function confirmRemovePin() {
    const targetId = pinTargetId
    if (!targetId || !pwdPassToken || manageBusy) return
    if (!removeArmed) {
      removeArmed = true
      return
    }
    manageBusy = true
    manageError = ''
    const res = await window.cr.auth.removeProfilePin(targetId, pwdPassToken)
    if (!res.ok) {
      manageBusy = false
      removeArmed = false
      manageError = res.error
      return
    }
    removeArmed = false
    editPassToken = ''
    pwdPassToken = ''
    await reload()
    if (view === 'forgotpin') {
      const target = profiles.find((p) => p.profile_id === targetId) ?? null
      if (pinIntent === 'edit') {
        if (target) {
          formName = target.profile_name || target.username || ''
          formAvatar = target.avatar || ''
          formWallpaper = target.wallpaper || ''
        }
        previewWallpaper = null
        formError = ''
        pinStatusMsg = 'Profile PIN removed.'
        deleteArmed = false
        manageBusy = false
        goto(buildUrl({ pin: null, intent: null, forgot: null, edit: targetId }), { replaceState: true })
        if (!avatarSets?.length) void loadAvatars()
        return
      }
      const sw = await window.cr.auth.switchProfile(targetId)
      manageBusy = false
      if (!sw.ok) {
        manageError = sw.error
        return
      }
      clearHome()
      if (target) setCurrentProfile(target)
      else void loadCurrentProfile(true)
      await loadPrefs(true)
      prefetchHome()
      goto('/home')
      return
    }
    manageBusy = false
    pinStatusMsg = 'Profile PIN removed.'
    history.back()
  }

  function onNewPinEntered(pin: string) {
    pendingPin = pin
    manageError = ''
    manageStep = 'confirm-pin'
    manageResetKey += 1
  }

  async function onConfirmPinEntered(pin: string) {
    const targetId = pinTargetId
    if (!targetId || !pwdPassToken || manageBusy) return
    if (pin !== pendingPin) {
      pendingPin = ''
      manageError = "PINs didn't match. Try again."
      manageStep = 'new-pin'
      manageResetKey += 1
      return
    }
    manageBusy = true
    manageError = ''
    const wasProtected = !!pinTargetProfile?.is_pin_protected
    const res = await window.cr.auth.setProfilePin(targetId, pin, pwdPassToken)
    if (!res.ok) {
      manageBusy = false
      pendingPin = ''
      manageError = res.error
      manageStep = 'new-pin'
      manageResetKey += 1
      return
    }
    const savedPassToken = pwdPassToken
    pwdPassToken = ''
    pendingPin = ''
    await reload()
    if (view === 'forgotpin') {
      const target = profiles.find((p) => p.profile_id === targetId) ?? null
      if (pinIntent === 'edit') {
        editPassToken = savedPassToken
        if (target) {
          formName = target.profile_name || target.username || ''
          formAvatar = target.avatar || ''
          formWallpaper = target.wallpaper || ''
        }
        previewWallpaper = null
        formError = ''
        pinStatusMsg = 'Profile PIN updated.'
        deleteArmed = false
        manageBusy = false
        goto(buildUrl({ pin: null, intent: null, forgot: null, edit: targetId }), { replaceState: true })
        if (!avatarSets?.length) void loadAvatars()
        return
      }
      // Verify the newly set PIN to obtain a profile_pin CrPassToken and switch straight into the profile.
      const pt = await window.cr.auth.obtainPassToken('profile_pin', pin, targetId)
      const sw = await window.cr.auth.switchProfile(targetId, pt.ok ? pt.data : savedPassToken)
      manageBusy = false
      if (!sw.ok) {
        manageError = sw.error
        manageStep = 'choose'
        return
      }
      clearHome()
      if (target) setCurrentProfile(target)
      else void loadCurrentProfile(true)
      await loadPrefs(true)
      prefetchHome()
      goto('/home')
      return
    }
    // Keep the freshly verified CrPassToken so Save Changes in Edit Profile can use the v2 validated endpoint.
    editPassToken = savedPassToken
    manageBusy = false
    pinStatusMsg = wasProtected ? 'Profile PIN updated.' : 'Profile PIN enabled.'
    history.back()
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
  let editingName = $state(false)
  let editingAccountPwd = $state(false)
  let focusAfterPick = '' // the tile to focus when back on Who's watching?
  const useOSK = typeof window !== 'undefined' && !window.cr?.steam // Steam's keyboard attaches to the field

  function beginEditName() {
    editingName = true
    requestAnimationFrame(() => {
      const id = view === 'edit' ? 'edit-name' : 'new-name'
      const el = document.getElementById(id) as HTMLInputElement | null
      if (el) {
        el.focus()
        const end = el.value.length
        el.setSelectionRange?.(end, end)
      }
    })
  }

  function finishEditName(refocusButton = true) {
    const id = view === 'edit' ? 'edit-name' : 'new-name'
    const el = document.getElementById(id) as HTMLInputElement | null
    if (document.activeElement === el) el?.blur()
    editingName = false
    if (refocusButton) {
      requestAnimationFrame(() => document.getElementById(view === 'edit' ? 'edit-name-btn' : 'new-name-btn')?.focus())
    }
  }

  function beginEditAccountPwd() {
    editingAccountPwd = true
    requestAnimationFrame(() => {
      const el = document.getElementById('pin-account-password') as HTMLInputElement | null
      el?.focus()
    })
  }

  function finishEditAccountPwd(refocusButton = true) {
    const el = document.getElementById('pin-account-password') as HTMLInputElement | null
    if (document.activeElement === el) el?.blur()
    editingAccountPwd = false
    if (refocusButton) {
      requestAnimationFrame(() => document.getElementById('pin-account-password-btn')?.focus())
    }
  }

  const activeFormWallpaper = $derived(previewWallpaper !== null ? previewWallpaper : formWallpaper)
  const nameFocusId = $derived(
    useOSK || editingName ? (view === 'edit' ? '#edit-name' : '#new-name') : view === 'edit' ? '#edit-name-btn' : '#new-name-btn'
  )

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
    if (profiles.length >= tierMaxProfiles) {
      void showPremiumBlocked('add', 'profile-add')
      return
    }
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
    if (p.is_pin_protected) {
      openPinPrompt(p, 'edit')
      return
    }
    editPassToken = ''
    formName = p.profile_name || p.username || ''
    formAvatar = p.avatar || ''
    formWallpaper = p.wallpaper || ''
    previewWallpaper = null
    formError = ''
    pinStatusMsg = ''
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
    const res = await window.cr.auth.updateProfile(editId, patch, editPassToken || undefined)
    if (!res.ok) {
      saving = false
      formError = res.error
      return
    }
    await reload()
    void loadCurrentProfile(true)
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
    tierMaxProfiles = res.data.tierMaxProfiles
    return true
  }

  function onProfileOptionsEvent(e: Event) {
    if (view !== 'pick' || busy) return
    const id = (e as CustomEvent<{ profileId?: string }>).detail?.profileId
    const target = (id ? profiles.find((p) => p.profile_id === id) : null) ?? profiles[activeIdx]
    if (target) startEdit(target)
  }

  // Clear live wallpaper preview and sensitive transient tokens when leaving their respective views.
  $effect(() => {
    if (view !== 'wallpaper') previewWallpaper = null
    if (view !== 'create' && view !== 'edit') editingName = false
    if (view !== 'managepin' && view !== 'forgotpin') {
      accountPassword = ''
      pwdPassToken = ''
      pendingPin = ''
      removeArmed = false
      editingAccountPwd = false
    }
    if (view === 'pick') {
      editPassToken = ''
      pinStatusMsg = ''
    }
  })

  // Focus the first thing on each screen when it opens.
  $effect(() => {
    if (phase !== 'ready') return
    const step = manageStep // track sub-step changes inside managepin / forgotpin
    const target =
      view === 'pin'
        ? 'pin-key-1'
        : view === 'managepin' || view === 'forgotpin'
          ? step === 'password'
            ? 'pin-pwd-submit'
            : step === 'choose'
              ? 'pin-action-change'
              : 'pin-key-1'
          : view === 'avatar'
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
    // A single unlocked profile on the way in (sign-in, launch) has nothing to choose: switch to it and go home.
    // Opening this screen on purpose (Settings → Switch profile, ?pick) or having a PIN-protected profile always stops here.
    if (
      profiles.length === 1 &&
      !profiles[0].is_pin_protected &&
      !$page.url.searchParams.has('pick') &&
      !isNew &&
      !isEdit &&
      !isPin
    ) {
      const sw = await window.cr.auth.switchProfile(profiles[0].profile_id)
      if (sw.ok) {
        clearHome()
        setCurrentProfile(profiles[0])
        await loadPrefs(true)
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
  {:else if phase === 'ready' && (view === 'pin' || view === 'forgotpin') && WALLPAPER(pinProfile?.wallpaper)}
    <div class="pointer-events-none fixed inset-0">
      <img
        src={WALLPAPER(pinProfile?.wallpaper)}
        alt=""
        class="absolute inset-0 h-full w-full object-cover transition-opacity duration-300 ease-out"
      />
      <div class="absolute inset-0 bg-surface/75"></div>
      <div class="absolute inset-0 bg-gradient-to-t from-surface via-surface/85 to-surface/50"></div>
    </div>
  {:else if phase === 'ready' && (view === 'create' || view === 'edit' || view === 'wallpaper' || view === 'managepin') && WALLPAPER(activeFormWallpaper)}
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
              {#if p.can_switch === false}
                <!-- CR's own premium-blocked style: 60% black over the avatar and its gold crown, replacing the PIN badge. -->
                <span
                  title="Needs Premium"
                  aria-label="Needs Premium"
                  class="absolute inset-0 grid place-items-center bg-black/60 text-[#FAB818]"
                >
                  <Icon name="crown" size={44} stroke={1.8} />
                </span>
              {:else if p.is_pin_protected}
                <span
                  title="PIN protected"
                  aria-label="PIN protected"
                  class="absolute right-2 bottom-2 grid h-7 w-7 place-items-center rounded-full bg-surface/90 text-white shadow ring-1 ring-white/15"
                >
                  <Icon name="lock" size={14} stroke={2.3} />
                </span>
              {/if}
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
  {:else if view === 'pin'}
    <PinPad
      title={pinProfile ? `Enter PIN for ${label(pinProfile)}` : 'Enter Profile PIN'}
      subtitle={pinIntent === 'edit' ? 'Verify PIN to edit this profile' : 'Enter your 4-digit Profile PIN to continue'}
      avatarSrc={pinProfile ? AVATAR(pinProfile.avatar) : null}
      avatarAlt={pinProfile ? label(pinProfile) : ''}
      busy={pinBusy}
      error={pinError}
      resetKey={pinResetKey}
      oncomplete={submitProfilePin}
      onforgot={startForgotPin}
      oncancel={() => history.back()}
    />
  {:else if view === 'managepin' || view === 'forgotpin'}
    {#if manageStep === 'password'}
      <div class="relative z-10 w-full max-w-md px-6 text-center">
        <div class="mx-auto mb-2.5 grid h-10 w-10 place-items-center rounded-xl bg-surface-2 text-brand ring-1 ring-white/10">
          <Icon name="shield-lock" size={20} />
        </div>
        <h1 class="text-xl font-black text-white">{view === 'forgotpin' ? 'Forgot Profile PIN?' : 'Verify your account'}</h1>
        <p class="mt-1 text-xs text-white/60">
          {#if view === 'forgotpin'}
            Enter your Crunchyroll account password to reset or remove the PIN{pinTargetProfile ? ` for ${label(pinTargetProfile)}` : ''}.
          {:else}
            Enter your Crunchyroll account password to {pinTargetProfile?.is_pin_protected ? 'change or remove' : 'set'} a PIN{pinTargetProfile ? ` for ${label(pinTargetProfile)}` : ''}.
          {/if}
        </p>

        <div class="mt-4 text-left">
          <label for={useOSK || editingAccountPwd ? 'pin-account-password' : 'pin-account-password-btn'} class="mb-1.5 block text-xs font-semibold text-white/60">
            Account password
          </label>
          {#if useOSK || editingAccountPwd}
            <input
              id="pin-account-password"
              type="password"
              autocomplete="current-password"
              data-focusable
              data-focus-self
              bind:value={accountPassword}
              placeholder="Account password"
              onblur={() => {
                if (!useOSK) {
                  editingAccountPwd = false
                  requestAnimationFrame(() => {
                    if (!document.activeElement || document.activeElement === document.body) {
                      document.getElementById('pin-account-password-btn')?.focus()
                    }
                  })
                }
              }}
              onkeydown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  if (!useOSK) finishEditAccountPwd(false)
                  void submitAccountPassword()
                } else if (e.key === 'Escape' && !useOSK) {
                  e.preventDefault()
                  finishEditAccountPwd(true)
                }
              }}
              class="w-full rounded-card bg-surface-2 px-3.5 py-2.5 text-base outline-none ring-2 ring-transparent select:ring-brand"
            />
          {:else}
            <button
              id="pin-account-password-btn"
              type="button"
              data-focusable
              data-focus-self
              onclick={beginEditAccountPwd}
              class="group flex w-full items-center justify-between gap-3 rounded-card bg-surface-2 px-3.5 py-2.5 text-left text-base outline-none ring-2 ring-transparent transition select:ring-brand"
            >
              <span class="truncate {accountPassword ? 'text-white' : 'text-white/35'}">
                {accountPassword ? '•'.repeat(Math.min(accountPassword.length, 24)) : 'Account password'}
              </span>
              <span class="shrink-0 text-[11px] font-bold text-brand opacity-0 transition group-select:opacity-100">
                Press A to edit
              </span>
            </button>
          {/if}
        </div>
        {#if useOSK}
          <div class="mt-2.5"><OnScreenKeyboard value={accountPassword} onchange={(v) => (accountPassword = v)} /></div>
        {/if}
        {#if manageError}<p class="mt-2.5 text-xs font-semibold text-brand">{manageError}</p>{/if}

        <div class="mt-4 flex justify-center gap-2.5">
          <button
            id="pin-pwd-submit"
            type="button"
            data-focusable
            data-focus-self
            disabled={manageBusy}
            onclick={submitAccountPassword}
            class="rounded-lg bg-brand px-6 py-2.5 text-sm font-bold text-black outline-none transition select:ring-4 select:ring-white/40 disabled:opacity-50 {!accountPassword
              ? 'opacity-75'
              : ''}"
          >
            {manageBusy ? 'Verifying…' : 'Continue'}
          </button>
          <button
            id="pin-pwd-cancel"
            type="button"
            data-focusable
            data-focus-self
            disabled={manageBusy}
            onclick={() => history.back()}
            class="rounded-lg bg-surface-2 px-5 py-2.5 text-sm font-bold text-white/85 outline-none transition select:ring-4 select:ring-white/30"
          >
            Cancel
          </button>
        </div>
      </div>
    {:else if manageStep === 'choose'}
      <div class="relative z-10 w-full max-w-sm px-6 text-center">
        <div class="mx-auto mb-2.5 grid h-10 w-10 place-items-center rounded-xl bg-brand/15 text-brand ring-1 ring-brand/30">
          <Icon name="lock" size={20} />
        </div>
        <h1 class="text-xl font-black text-white">{view === 'forgotpin' ? 'Reset Profile PIN' : 'Manage Profile PIN'}</h1>
        <p class="mt-1 text-xs text-white/60">
          PIN protection is enabled{pinTargetProfile ? ` for ${label(pinTargetProfile)}` : ''}.
        </p>
        {#if manageError}<p class="mt-2.5 text-xs font-semibold text-brand">{manageError}</p>{/if}

        <div class="mt-4 flex flex-col gap-2.5">
          <button
            id="pin-action-change"
            type="button"
            data-focusable
            data-focus-self
            disabled={manageBusy}
            onclick={startChangePin}
            class="rounded-lg bg-brand px-5 py-2.5 text-sm font-bold text-black outline-none transition select:ring-4 select:ring-white/40 disabled:opacity-50"
          >
            {view === 'forgotpin' ? 'Set new PIN' : 'Change PIN'}
          </button>
          <button
            id="pin-action-remove"
            type="button"
            data-focusable
            data-focus-self
            disabled={manageBusy}
            onclick={confirmRemovePin}
            onblur={() => (removeArmed = false)}
            class="rounded-lg px-5 py-2.5 text-sm font-bold outline-none transition select:ring-4 select:ring-white/30 disabled:opacity-50 {removeArmed
              ? 'bg-red-600 text-white'
              : 'bg-surface-2 text-red-300/90 select:bg-red-600/25'}"
          >
            {manageBusy ? 'Removing…' : removeArmed ? 'Press again to remove PIN' : 'Remove PIN'}
          </button>
          <button
            id="pin-action-cancel"
            type="button"
            data-focusable
            data-focus-self
            disabled={manageBusy}
            onclick={() => history.back()}
            class="rounded-lg bg-surface-2 px-5 py-2.5 text-sm font-bold text-white/85 outline-none transition select:ring-4 select:ring-white/30"
          >
            Back
          </button>
        </div>
      </div>
    {:else if manageStep === 'new-pin'}
      <PinPad
        title={view === 'forgotpin' || pinTargetProfile?.is_pin_protected ? 'Enter a new 4-digit PIN' : 'Set a 4-digit PIN'}
        subtitle={pinTargetProfile ? label(pinTargetProfile) : ''}
        avatarSrc={AVATAR(view === 'forgotpin' ? pinTargetProfile?.avatar : formAvatar)}
        avatarAlt={pinTargetProfile ? label(pinTargetProfile) : ''}
        busy={manageBusy}
        error={manageError}
        resetKey={manageResetKey}
        oncomplete={onNewPinEntered}
        oncancel={() => history.back()}
      />
    {:else}
      <PinPad
        title="Confirm your 4-digit PIN"
        subtitle={pinTargetProfile ? label(pinTargetProfile) : ''}
        avatarSrc={AVATAR(view === 'forgotpin' ? pinTargetProfile?.avatar : formAvatar)}
        avatarAlt={pinTargetProfile ? label(pinTargetProfile) : ''}
        busy={manageBusy}
        error={manageError}
        resetKey={manageResetKey}
        oncomplete={onConfirmPinEntered}
        oncancel={() => {
          pendingPin = ''
          manageError = ''
          manageStep = 'new-pin'
          manageResetKey += 1
        }}
      />
    {/if}
  {:else if view === 'create' || view === 'edit'}
    <div class="relative z-10 w-full max-w-lg px-6 text-center">
      <h1 class="mb-3.5 text-2xl font-black">{view === 'edit' ? 'Edit Profile' : 'Create Profile'}</h1>

      <div class="mb-4 flex flex-wrap items-center justify-center gap-5">
        <!-- Avatar preview + button -->
        <div class="flex flex-col items-center gap-2">
          <div class="h-20 w-20 overflow-hidden rounded-xl bg-surface-2 ring-2 ring-white/15">
            <img src={AVATAR(formAvatar)} alt="Chosen avatar" onerror={onAvatarError} class="h-full w-full object-cover" />
          </div>
          <button
            id={view === 'edit' ? 'edit-avatar' : 'new-avatar'}
            data-focusable
            data-focus-self
            data-right={view === 'edit' ? '#edit-wallpaper' : '#new-wallpaper'}
            data-down={nameFocusId}
            onclick={openAvatarPicker}
            class="rounded-full bg-surface-2 px-3.5 py-1 text-xs font-bold text-white/85 outline-none transition select:ring-2 select:ring-brand"
            >Change avatar</button
          >
        </div>

        <!-- Background wallpaper preview + button -->
        <div class="flex flex-col items-center gap-2">
          <div class="relative h-20 w-40 overflow-hidden rounded-xl bg-surface-2 ring-2 ring-white/15">
            {#if WALLPAPER(formWallpaper)}
              <img src={WALLPAPER(formWallpaper)} alt="Chosen background" class="h-full w-full object-cover" />
            {:else}
              <div class="grid h-full w-full place-items-center px-2 text-[11px] font-semibold text-white/40">
                Default dark background
              </div>
            {/if}
          </div>
          <button
            id={view === 'edit' ? 'edit-wallpaper' : 'new-wallpaper'}
            data-focusable
            data-focus-self
            data-left={view === 'edit' ? '#edit-avatar' : '#new-avatar'}
            data-down={nameFocusId}
            onclick={openWallpaperPicker}
            class="rounded-full bg-surface-2 px-3.5 py-1 text-xs font-bold text-white/85 outline-none transition select:ring-2 select:ring-brand"
            >Change background</button
          >
        </div>
      </div>

      <label
        for={useOSK || editingName ? (view === 'edit' ? 'edit-name' : 'new-name') : view === 'edit' ? 'edit-name-btn' : 'new-name-btn'}
        class="mb-1.5 block text-left text-xs font-semibold text-white/60"
      >
        Profile name
      </label>
      {#if useOSK || editingName}
        <input
          id={view === 'edit' ? 'edit-name' : 'new-name'}
          data-focusable
          data-focus-self
          data-up={view === 'edit' ? '#edit-avatar' : '#new-avatar'}
          data-down={view === 'edit' ? '#edit-pin' : '#new-teen'}
          maxlength="50"
          bind:value={formName}
          placeholder="Profile name"
          onblur={() => {
            if (!useOSK) {
              editingName = false
              requestAnimationFrame(() => {
                if (!document.activeElement || document.activeElement === document.body) {
                  document.getElementById(view === 'edit' ? 'edit-name-btn' : 'new-name-btn')?.focus()
                }
              })
            }
          }}
          onkeydown={(e) => {
            if (!useOSK && (e.key === 'Enter' || e.key === 'Escape')) {
              e.preventDefault()
              finishEditName(true)
            }
          }}
          class="w-full rounded-card bg-surface-2 px-3.5 py-2.5 text-base outline-none ring-2 ring-transparent select:ring-brand"
        />
      {:else}
        <input id={view === 'edit' ? 'edit-name' : 'new-name'} type="hidden" value={formName} />
        <button
          id={view === 'edit' ? 'edit-name-btn' : 'new-name-btn'}
          type="button"
          data-focusable
          data-focus-self
          data-up={view === 'edit' ? '#edit-avatar' : '#new-avatar'}
          data-down={view === 'edit' ? '#edit-pin' : '#new-teen'}
          onclick={beginEditName}
          class="group flex w-full items-center justify-between gap-3 rounded-card bg-surface-2 px-3.5 py-2.5 text-left text-base outline-none ring-2 ring-transparent transition select:ring-brand"
        >
          <span class="truncate {formName ? 'text-white' : 'text-white/35'}">{formName || 'Profile name'}</span>
          <span class="shrink-0 text-[11px] font-bold text-brand opacity-0 transition group-select:opacity-100">
            Press A to edit
          </span>
        </button>
      {/if}
      {#if useOSK}
        <div class="mt-2.5"><OnScreenKeyboard value={formName} onchange={(v) => (formName = v.slice(0, 50))} /></div>
      {/if}
      {#if view === 'create'}
        <div class="mt-3 flex items-stretch gap-2">
          <button
            id="new-teen"
            data-focusable
            data-focus-self
            data-up={nameFocusId}
            data-down="#new-create"
            data-right="#new-teen-help"
            role="switch"
            aria-checked={formTeen}
            onclick={() => (formTeen = !formTeen)}
            class="flex min-w-0 flex-1 items-center justify-between gap-3 rounded-card bg-surface-2 px-3.5 py-2.5 text-left outline-none transition select:ring-2 select:ring-brand"
          >
            <span class="min-w-0">
              <span class="block text-sm font-bold text-white/90">Teen profile</span>
              <span class="block text-[11px] text-white/50">Only titles rated 14+ or lower. The limit can be changed later.</span>
            </span>
            <span class="relative h-5 w-10 shrink-0 rounded-full transition-colors {formTeen ? 'bg-brand' : 'bg-surface-3'}">
              <span class="absolute top-0.5 h-4 w-4 rounded-full bg-white transition-all {formTeen ? 'left-[1.375rem]' : 'left-0.5'}"></span>
            </span>
          </button>
          <button
            id="new-teen-help"
            data-focusable
            data-focus-self
            data-up={nameFocusId}
            data-down="#new-cancel"
            data-left="#new-teen"
            aria-label="About content ratings"
            onclick={openRatingsHelp}
            class="w-11 shrink-0 rounded-card bg-surface-2 text-base font-black text-white/80 outline-none transition select:ring-2 select:ring-brand"
            >?</button
          >
        </div>
      {:else if editingProfile}
        <div class="mt-3">
          <button
            id="edit-pin"
            type="button"
            data-focusable
            data-focus-self
            data-up={nameFocusId}
            data-down="#edit-save"
            onclick={openManagePin}
            class="flex w-full items-center justify-between gap-3 rounded-card bg-surface-2 px-3.5 py-2.5 text-left outline-none transition select:ring-2 select:ring-brand"
          >
            <span class="flex min-w-0 items-center gap-3">
              <span
                class="grid h-8 w-8 shrink-0 place-items-center rounded-lg {editingProfile.is_pin_protected
                  ? 'bg-brand/20 text-brand'
                  : 'bg-surface-3 text-white/60'}"
              >
                <Icon name="lock" size={16} />
              </span>
              <span class="min-w-0">
                <span class="block text-sm font-bold text-white/90">Profile PIN</span>
                <span class="block text-[11px] text-white/50">
                  {editingProfile.is_pin_protected
                    ? '4-digit PIN enabled — change or remove PIN'
                    : 'Lock this profile with a 4-digit PIN'}
                </span>
              </span>
            </span>
            <span
              class="flex shrink-0 items-center gap-1 text-xs font-bold {editingProfile.is_pin_protected
                ? 'text-brand'
                : 'text-white/60'}"
            >
              {editingProfile.is_pin_protected ? 'On' : 'Off'}
              <Icon name="chevron-right" size={15} />
            </span>
          </button>
        </div>
      {/if}
      {#if pinStatusMsg}<p class="mt-2 text-xs font-semibold text-emerald-400">{pinStatusMsg}</p>{/if}
      {#if formError}<p class="mt-2 text-xs text-brand">{formError}</p>{/if}

      <div class="mt-4 flex flex-wrap justify-center gap-2.5">
        {#if view === 'create'}
          <button
            id="new-create"
            data-focusable
            data-focus-self
            data-up="#new-teen"
            data-right="#new-cancel"
            disabled={saving || !formName.trim()}
            onclick={submitCreate}
            class="rounded-lg bg-brand px-6 py-2.5 text-sm font-bold text-black outline-none transition select:ring-4 select:ring-white/40 disabled:opacity-50"
            >{saving ? 'Creating…' : 'Create Profile'}</button
          >
          <button
            id="new-cancel"
            data-focusable
            data-focus-self
            data-up="#new-teen"
            data-left="#new-create"
            onclick={() => history.back()}
            class="rounded-lg bg-surface-2 px-5 py-2.5 text-sm font-bold text-white/85 outline-none transition select:ring-4 select:ring-white/30"
            >Cancel</button
          >
        {:else}
          <button
            id="edit-save"
            data-focusable
            data-focus-self
            data-up="#edit-pin"
            data-right="#edit-cancel"
            disabled={saving || !formName.trim()}
            onclick={submitEdit}
            class="rounded-lg bg-brand px-6 py-2.5 text-sm font-bold text-black outline-none transition select:ring-4 select:ring-white/40 disabled:opacity-50"
            >{saving ? 'Saving…' : 'Save Changes'}</button
          >
          <button
            id="edit-cancel"
            data-focusable
            data-focus-self
            data-up="#edit-pin"
            data-left="#edit-save"
            onclick={() => history.back()}
            class="rounded-lg bg-surface-2 px-5 py-2.5 text-sm font-bold text-white/85 outline-none transition select:ring-4 select:ring-white/30"
            >Cancel</button
          >
          {#if editingProfile && !editingProfile.is_primary && profiles.length > 1}
            <button
              id="edit-delete"
              data-focusable
              data-focus-self
              data-up="#edit-pin"
              data-left="#edit-cancel"
              disabled={deleting}
              onclick={confirmDeleteProfile}
              onblur={() => (deleteArmed = false)}
              class="rounded-lg px-4 py-2.5 text-sm font-bold outline-none transition select:ring-4 select:ring-white/30 disabled:opacity-50 {deleteArmed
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

  {#if busy || pinBusy || (manageBusy && (manageStep === 'confirm-pin' || manageStep === 'choose'))}
    <div class="absolute inset-0 z-20 grid place-items-center bg-surface/70">
      <div class="h-10 w-10 animate-spin rounded-full border-2 border-white/20 border-t-brand"></div>
    </div>
  {/if}
</div>
