<script lang="ts">
  import { onMount, tick } from 'svelte'
  import { fade, fly } from 'svelte/transition'
  import { cubicOut } from 'svelte/easing'
  import { goto } from '$app/navigation'
  import { page } from '$app/stores'
  import {
    watchTogether,
    findNearbyLanRoomByCode,
    hostParty,
    joinLanParty,
    joinOnlineParty,
    joinProximityParty,
    kickAllPeers,
    leaveParty,
    requestLanVideoStream,
    setHostLanVideoMode,
    setHostOnly,
    setRoomLocked,
    setRoomSecurity,
    startNearbyScan,
    stopNearbyScan
  } from '$lib/watchTogether/session'
  import { formatProximityPin, isCrAvatarFile, normalizeRoomCode, parseJoinTarget } from '$lib/watchTogether/syncEngine'
  import { joinRoom } from '$lib/watchTogether/joinMoment'
  import { playSound, warmSounds } from '$lib/watchTogether/sounds'
  import { currentProfile, avatarUrl, onAvatarError } from '$lib/api/profileStore'
  import { downloads, needsMediaSetup, refreshDownloads } from '$lib/downloads/store'
  import Icon from '$lib/ui/Icon.svelte'
  import OnScreenKeyboard from '$lib/ui/OnScreenKeyboard.svelte'
  import WatchTogetherIntro from '$lib/watchTogether/WatchTogetherIntro.svelte'
  import { wtIntro, openWtIntroIfNew } from '$lib/watchTogether/intro'

  const joinScreen = $derived($page.url.searchParams.has('join'))
  const active = $derived($watchTogether.active)
  const introOpen = $derived($wtIntro.open)
  const isHost = $derived($watchTogether.role === 'host')
  const pb = $derived($watchTogether.playback)
  let codeInput = $state('')
  let startingHost = $state(false)
  let confirmOfflineSwitch = $state(false)
  // The host's room configuration lives in a side drawer, so the room screen keeps just three buttons.
  let settingsOpen = $state(false)
  const drawerShown = $derived(settingsOpen && isHost && active)
  const streamOn = $derived($watchTogether.mode === 'lan-video')
  const cacheAvailable = $derived($downloads.available)
  const setupDue = $derived(needsMediaSetup($downloads))
  const hasOnlinePeer = $derived($watchTogether.peers.some((p) => p.transport !== 'lan'))
  const streamAvailable = $derived(
    streamOn || (cacheAvailable && !setupDue && $watchTogether.lanConnected && !hasOnlinePeer)
  )
  function openSettings() {
    settingsOpen = true
    void refreshDownloads()
    void tick().then(() => document.querySelector<HTMLElement>('#wt-room-settings [data-focusable]')?.focus())
  }
  function closeSettings() {
    if (!settingsOpen) return
    settingsOpen = false
    void tick().then(() => document.getElementById('wt-settings')?.focus())
  }
  let isOnline = $state(typeof navigator === 'undefined' ? true : navigator.onLine)
  // On the Deck the D-pad can't leave a focused text field, so the code box is a button until A is pressed
  // (same pattern as Search): A opens the field + Steam keyboard, and closing it turns it back into a button.
  let editingCode = $state(false)
  let codeEl: HTMLInputElement | undefined = $state()
  // The Steam keyboard only exists when CrunchyDeck is launched through Steam. Otherwise (desktop / dev launch)
  // the code box opens the app's own keyboard underneath it, as Search and Settings do.
  const useOSK = typeof window !== 'undefined' && !window.cr?.steam
  let keyboardOpen = $state(false)
  // Codes format themselves as you type (K7M-2P9); digits become a 6-digit PIN (482-917); a dot or colon means a LAN address.
  const formatCode = (raw: string) => (/[.:]/.test(raw) ? raw : /^[\d\s-]+$/.test(raw) ? formatProximityPin(raw) : normalizeRoomCode(raw))
  function openCodeEntry() {
    if (useOSK) {
      keyboardOpen = true
      void tick().then(() => document.getElementById('key-0-0')?.focus())
      return
    }
    editingCode = true
    requestAnimationFrame(() => codeEl?.focus())
  }
  function closeKeyboard() {
    if (!keyboardOpen) return
    keyboardOpen = false
    void tick().then(() => document.getElementById('wt-code-btn')?.focus())
  }
  const avatarSrc = (a: string | null | undefined) => avatarUrl(isCrAvatarFile(a) ? a : undefined)
  let hint = $state('')

  // Everyone in the room as round seats. A guest only knows the host, so only the host sees empty seats.
  const seats = $derived.by(() => {
    const s = $watchTogether
    const me = { key: 'you', name: 'You', avatar: $currentProfile?.avatar ?? null, host: isHost, transport: null as 'lan' | 'p2p' | null }
    if (isHost) return [me, ...s.peers.map((p) => ({ key: p.peerId, name: p.name, avatar: p.avatar, host: false, transport: p.transport }))]
    return [{ key: 'host', name: s.hostName || 'Host', avatar: s.hostAvatar, host: true, transport: null as 'lan' | 'p2p' | null }, me]
  })

  onMount(() => {
    warmSounds()
    void startNearbyScan()
    openWtIntroIfNew()
    const syncOnline = () => {
      isOnline = navigator.onLine
    }
    window.addEventListener('online', syncOnline)
    window.addEventListener('offline', syncOnline)
    // B: close the room settings drawer or the code keyboard, whichever is open
    const onCloseMenu = () => {
      closeSettings()
      closeKeyboard()
    }
    window.addEventListener('cr:closemenu', onCloseMenu)
    return () => {
      window.removeEventListener('cr:closemenu', onCloseMenu)
      window.removeEventListener('online', syncOnline)
      window.removeEventListener('offline', syncOnline)
      stopNearbyScan()
      wtIntro.set({ open: false, step: 0 }) // left mid-way: not marked seen, so it shows again next time
    }
  })

  // Put the controller on the first control whenever the screen changes (menu / join / room).
  // Skips the code box so landing on the join screen never pops the Steam keyboard.
  $effect(() => {
    void [joinScreen, active, introOpen, confirmOfflineSwitch]
    void tick().then(() => {
      if (confirmOfflineSwitch) {
        document.getElementById('wt-confirm-offline-cancel')?.focus()
        return
      }
      document.querySelector<HTMLElement>('#app-content [data-focusable]:not(input)')?.focus()
    })
  })

  function host() {
    if (startingHost) return
    hint = ''
    confirmOfflineSwitch = false
    const offline = typeof navigator !== 'undefined' && !navigator.onLine
    if (offline && !cacheAvailable) {
      hint = 'Hosting offline rooms requires offline support, which is not included in this build. Connect to Wi-Fi to host, or join a friend’s room.'
      return
    }
    startingHost = true
    playSound('join') // on the press, not after the LAN server has started
    hostParty(offline ? { enableOnline: false, proximity: true } : { enableOnline: true })
      .catch((e: unknown) => (hint = e instanceof Error ? e.message : String(e)))
      .finally(() => {
        startingHost = false
      })
  }

  function switchHostRoomType(toOffline: boolean) {
    if (startingHost) return
    hint = ''
    confirmOfflineSwitch = false
    startingHost = true
    hostParty(toOffline ? { enableOnline: false, proximity: true } : { enableOnline: true })
      .catch((e: unknown) => (hint = e instanceof Error ? e.message : String(e)))
      .finally(() => {
        startingHost = false
      })
  }

  const SECURITY_ORDER: LanRoomSecurity[] = ['approval', 'code-approval', 'code', 'open']
  const securityTitle = $derived(
    $watchTogether.roomSecurity === 'code-approval'
      ? 'Room security · Code + Ask to join'
      : $watchTogether.roomSecurity === 'code'
        ? 'Room security · Code required'
        : $watchTogether.roomSecurity === 'approval'
          ? 'Room security · Ask to join'
          : 'Room security · Open (10 min)'
  )
  const securitySub = $derived(
    $watchTogether.roomSecurity === 'code-approval'
      ? $watchTogether.publicWifi
        ? 'Public Wi-Fi detected — friends need this code and your approval'
        : 'Friends on Wi-Fi must enter your room code and you tap Accept'
      : $watchTogether.roomSecurity === 'code'
        ? 'Friends on Wi-Fi must enter your room code to join'
        : $watchTogether.roomSecurity === 'approval'
          ? 'You tap Accept before anyone on Wi-Fi can join'
          : 'Open on Wi-Fi for 10 min, then automatically returns to Ask to join'
  )
  function cycleRoomSecurity() {
    const idx = SECURITY_ORDER.indexOf($watchTogether.roomSecurity)
    const next = SECURITY_ORDER[(idx + 1) % SECURITY_ORDER.length]
    void setRoomSecurity(next)
  }

  async function joinByCode() {
    const t = parseJoinTarget(codeInput)
    if (!t) {
      hint = 'Enter a room code (K7M-2P9) or a 6-digit offline PIN (482-917)'
      return
    }
    hint = ''
    keyboardOpen = false
    if (t.kind === 'pin') {
      joinRoom(`Nearby PIN ${formatProximityPin(t.pin)}`, () => joinProximityParty(t.pin), null, { timeoutMs: 65_000 })
      return
    }
    if (t.kind === 'lan') {
      joinRoom(t.ip, () => joinLanParty(t.ip, t.port))
    } else {
      // Match same-Wi-Fi rooms via opaque roomTag (plaintext roomCode is never broadcast over UDP).
      const localMatch = await findNearbyLanRoomByCode(t.code)
      if (localMatch) {
        if (localMatch.proximity) {
          hint = `Enter ${localMatch.hostName}'s 6-digit PIN to join`
          return
        }
        const needsCodeSecret = localMatch.security === 'code' || localMatch.security === 'code-approval'
        joinRoom(
          `${localMatch.hostName}'s room`,
          () => joinLanParty(localMatch.ip, localMatch.port, false, needsCodeSecret ? { roomCode: t.code } : {}),
          localMatch.hostAvatar,
          localMatch.requireApproval ? { timeoutMs: 65_000 } : undefined
        )
        return
      }
      joinRoom(`Room ${t.code}`, async () => {
        if (!navigator.onLine) throw new Error('Room codes need internet. Enter a 6-digit PIN for nearby offline rooms.')
        await joinOnlineParty(t.code)
      })
    }
  }

  const bigBtn =
    'rounded-full bg-brand px-6 py-2.5 text-base font-black text-black outline-none transition select:scale-105 select:ring-4 select:ring-white/50'
  const softBtn =
    'rounded-full bg-surface-2 px-6 py-2.5 text-base font-bold text-white outline-none transition select:scale-105 select:bg-white select:text-black'
</script>

{#snippet tile(id: string, icon: string, label: string, sub: string, onclick: () => void)}
  <button
    {id}
    data-focusable
    data-focus-self
    {onclick}
    class="group flex h-72 w-72 flex-col items-center justify-center gap-4 rounded-[2.25rem] bg-surface-1 outline-none transition duration-150 select:scale-105 select:bg-brand select:text-black"
  >
    <span class="grid h-28 w-28 place-items-center rounded-full bg-white/5 text-brand transition group-select:bg-black/10 group-select:text-black">
      <Icon name={icon} size={60} stroke={1.75} />
    </span>
    <span class="text-3xl font-black">{label}</span>
    <span class="-mt-2 text-sm font-semibold text-white/45 group-select:text-black/60">{sub}</span>
  </button>
{/snippet}

{#if introOpen}<WatchTogetherIntro />{/if}

<div class="relative flex h-screen flex-col items-center justify-center overflow-y-auto px-8 py-6 text-center" inert={drawerShown}>
  {#if $watchTogether.toast}
    <div class="absolute right-8 top-6 rounded-full bg-surface-2 px-4 py-1.5 text-sm font-bold ring-1 ring-white/10">
      {$watchTogether.toast.text}
    </div>
  {/if}

  {#if active}
    <p class="text-xs font-bold uppercase tracking-[0.25em] text-white/40">
      {isHost ? ($watchTogether.proximity ? 'Private nearby room' : 'Your room') : `${$watchTogether.hostName || 'Host'}'s room`}
    </p>
    {#if isHost && $watchTogether.roomCode}
      <div class="mt-2 flex items-center gap-2 rounded-full bg-surface-1 px-6 py-1 font-mono text-3xl font-black tracking-[0.12em] text-brand ring-1 ring-white/10">
        {#if $watchTogether.proximity}
          <Icon name="shield-lock" size={24} />
        {/if}
        <span>{$watchTogether.roomCode}</span>
      </div>
      {#if $watchTogether.proximity}
        <p class="mt-2 max-w-md text-xs text-white/55">
          {$watchTogether.proximityHidden ? 'Hidden private Wi-Fi active — not listed publicly. ' : 'Private nearby Wi-Fi active. '}
          Share this 6-digit PIN; you'll tap Accept before anyone can join.
        </p>
      {:else if $watchTogether.roomSecurity === 'code-approval'}
        <p class="mt-2 max-w-md text-xs text-white/55">
          {$watchTogether.publicWifi ? 'Open Wi-Fi detected — ' : ''}Code + Ask to join. Friends must enter this code and you'll tap Accept.
        </p>
      {:else if $watchTogether.roomSecurity === 'code'}
        <p class="mt-2 text-xs text-white/55">Code required — friends on your Wi-Fi or online must enter this code to join.</p>
      {:else if $watchTogether.roomSecurity === 'approval'}
        <p class="mt-2 text-xs text-white/55">Ask to join — you'll tap Accept before anyone on your Wi-Fi enters.</p>
      {:else}
        <p class="mt-2 text-xs text-white/45">Open on your Wi-Fi for 10 min, then automatically switches back to Ask to join.</p>
      {/if}
    {/if}

    <div class="my-6 flex flex-wrap justify-center gap-5">
      {#each seats as seat (seat.key)}
        <div class="seat-in flex w-20 flex-col items-center gap-1.5">
          <div class="relative">
            <img
              src={avatarSrc(seat.avatar)}
              alt=""
              onerror={onAvatarError}
              class="h-16 w-16 rounded-full object-cover ring-[3px] {seat.key === 'you' ? 'ring-brand' : 'ring-white/15'}"
            />
            {#if seat.host}
              <span class="absolute -right-1.5 -top-1.5 grid h-6 w-6 place-items-center rounded-full bg-amber-400 text-black ring-[3px] ring-surface">
                <Icon name="crown" size={14} />
              </span>
            {/if}
          </div>
          <span class="max-w-full truncate text-xs font-bold">{seat.name}</span>
          {#if seat.transport}
            <span class="text-[10px] font-bold uppercase tracking-wide {seat.transport === 'lan' ? 'text-emerald-400/80' : 'text-white/40'}">
              {seat.transport === 'lan' ? 'Wi-Fi' : 'Online'}
            </span>
          {/if}
        </div>
      {/each}
      {#if isHost}
        {#each { length: Math.max(0, 4 - seats.length) } as _}
          <div class="flex w-20 flex-col items-center gap-1.5">
            <div class="seat-wait h-16 w-16 rounded-full border-[3px] border-dashed border-white/15"></div>
            <span class="text-xs text-white/30">Waiting…</span>
          </div>
        {/each}
      {/if}
    </div>

    <p class="mb-5 max-w-xl text-sm text-white/60">
      {#if pb}
        Now playing
        <span class="font-bold text-white">
          {pb.seriesTitle || pb.title}{pb.episodeNumber != null ? ` · E${pb.episodeNumber}` : ''}
        </span>
      {:else if isHost}
        Pick something and everyone follows along.
      {:else}
        Waiting for {$watchTogether.hostName || 'the host'} to pick something…
      {/if}
    </p>

    <div class="flex flex-wrap justify-center gap-3">
      {#if isHost}
        <button
          id="wt-pick"
          data-focusable
          data-focus-self
          onclick={() => goto($watchTogether.proximity || !navigator.onLine ? '/downloads' : '/home')}
          class={bigBtn}
        >
          {$watchTogether.proximity ? 'Pick a downloaded episode' : 'Pick something to watch'}
        </button>
        <button id="wt-settings" data-focusable data-focus-self onclick={openSettings} class="{softBtn} flex items-center gap-2">
          <Icon name="settings" size={18} /> Room settings
        </button>
        <button id="wt-end" data-focusable data-focus-self onclick={() => leaveParty(true)} class={softBtn}>End room</button>
      {:else}
        {#if $watchTogether.lanConnected && pb?.videoShareAvailable}
          <button id="wt-watch-stream" data-focusable data-focus-self onclick={() => requestLanVideoStream()} class={bigBtn}>
            Watch {$watchTogether.hostName || 'host'}'s screen
          </button>
        {/if}
        <button id="wt-leave" data-focusable data-focus-self onclick={() => leaveParty(false)} class={softBtn}>Leave</button>
      {/if}
    </div>
    {#if isHost && confirmOfflineSwitch}
      <div class="fixed inset-0 z-50 grid place-items-center bg-black/70 px-6">
        <div class="w-96 rounded-card bg-surface-1 p-6 text-center shadow-2xl">
          <p class="mb-1.5 text-lg font-black">Switch to offline nearby?</p>
          <p class="mb-5 text-sm text-white/60">
            Starts a hidden private Wi-Fi with a 6-digit PIN and disconnects from your normal Wi-Fi until the room ends.
          </p>
          <div class="flex justify-center gap-3">
            <button
              id="wt-confirm-offline-cancel"
              data-focusable
              data-focus-self
              data-left="#wt-confirm-offline-cancel"
              data-right="#wt-confirm-offline-go"
              data-up="#wt-confirm-offline-cancel"
              data-down="#wt-confirm-offline-cancel"
              onclick={() => (confirmOfflineSwitch = false)}
              class="rounded-card bg-surface-3 px-5 py-2.5 font-bold outline-none transition select:shadow-[0_0_0_2px_#F47521]"
            >
              Cancel
            </button>
            <button
              id="wt-confirm-offline-go"
              data-focusable
              data-focus-self
              data-left="#wt-confirm-offline-cancel"
              data-right="#wt-confirm-offline-go"
              data-up="#wt-confirm-offline-go"
              data-down="#wt-confirm-offline-go"
              onclick={() => switchHostRoomType(true)}
              class="rounded-card bg-brand px-5 py-2.5 font-bold text-black outline-none transition select:shadow-[0_0_0_2px_#fff]"
            >
              {startingHost ? 'Starting…' : 'Switch'}
            </button>
          </div>
        </div>
      </div>
    {/if}
    {#if hint}<p class="mt-3 text-sm text-red-300">{hint}</p>{/if}
  {:else if joinScreen}
    <h1 class="text-2xl font-black">Join a room</h1>
    <p class="mt-1 text-sm text-white/45">Rooms on your Wi-Fi show up here.</p>

    <!-- hidden while the code keyboard is open, so the keyboard fits on the Deck's screen -->
    <!-- one non-shrinking scroll row: wrapped rows got squashed by the h-screen column and overlapped the code box -->
    <div
      class="my-3 flex min-h-[11rem] w-full shrink-0 items-center gap-4 overflow-x-auto px-6 py-3 [justify-content:safe_center] [scrollbar-width:none]"
      class:hidden={keyboardOpen}
    >
      {#each $watchTogether.nearbyRooms as room, i (`${room.ip}:${room.port}`)}
        <button
          id={`wt-room-${i}`}
          data-focusable
          data-focus-self
          onclick={() => {
            if (room.proximity) {
              codeInput = ''
              hint = `Enter ${room.hostName}'s 6-digit PIN below`
              openCodeEntry()
              return
            }
            if (room.security === 'code' || room.security === 'code-approval') {
              codeInput = ''
              hint = `Enter ${room.hostName}'s room code below`
              openCodeEntry()
              return
            }
            joinRoom(
              `${room.hostName}'s room`,
              () => joinLanParty(room.ip, room.port),
              room.hostAvatar,
              room.requireApproval ? { timeoutMs: 65_000 } : undefined
            )
          }}
          class="seat-in flex w-40 shrink-0 flex-col items-center gap-1.5 rounded-[1.5rem] bg-surface-1 p-4 outline-none transition select:scale-105 select:bg-surface-2 select:ring-4 select:ring-brand"
        >
          <img src={avatarSrc(room.hostAvatar)} alt="" onerror={onAvatarError} class="mb-1 h-16 w-16 rounded-full object-cover ring-[3px] ring-white/15" />
          <span class="max-w-full truncate text-base font-extrabold">{room.hostName}</span>
          <span class="max-w-full truncate text-xs text-white/50">
            {room.proximity
              ? '6-digit PIN required'
              : room.security === 'code-approval'
                ? 'Code + Approval'
                : room.security === 'code'
                  ? 'Code required'
                  : room.requireApproval
                    ? 'Host approval'
                    : room.episodeLabel || room.title}
          </span>
          <span class="flex items-center gap-1.5 text-xs font-bold text-white/60">
            <Icon name={room.proximity || room.security === 'code' || room.security === 'code-approval' || room.requireApproval ? 'shield-lock' : 'users'} size={14} />{room.peers}
          </span>
        </button>
      {:else}
        <div class="flex flex-col items-center gap-5 text-white/45">
          <div class="radar relative grid h-20 w-20 place-items-center text-brand"><Icon name="broadcast" size={32} /></div>
          <p class="text-sm">Looking for rooms nearby…</p>
        </div>
      {/each}
    </div>

    <div class="flex w-full max-w-md gap-3">
      {#if editingCode}
        <input
          id="wt-code-input"
          bind:this={codeEl}
          data-focusable
          data-focus-self
          type="text"
          value={codeInput}
          oninput={(e) => {
            const el = e.currentTarget
            codeInput = el.value = formatCode(el.value)
          }}
          placeholder="Code (K7M-2P9) or 6-digit PIN"
          onblur={() => {
            editingCode = false
            requestAnimationFrame(() => {
              if (!document.activeElement || document.activeElement === document.body) document.getElementById('wt-code-btn')?.focus()
            })
          }}
          onkeydown={(e) => {
            if (e.key !== 'Enter') return
            // The joining card focuses its Cancel button straight away. Swallow this Enter so neither the
            // layout's key handler nor the follow-up keypress "presses" that button.
            e.preventDefault()
            e.stopPropagation()
            joinByCode()
          }}
          class="min-w-0 flex-1 rounded-full bg-surface-1 px-5 py-2.5 text-center font-mono text-base text-white placeholder-white/30 outline-none ring-1 ring-white/10 focus:ring-4 focus:ring-brand"
        />
      {:else}
        <button
          id="wt-code-btn"
          data-focusable
          data-focus-self
          onclick={openCodeEntry}
          class="min-w-0 flex-1 truncate rounded-full bg-surface-1 px-5 py-2.5 text-center font-mono text-base outline-none ring-1 ring-white/10 transition select:ring-4 select:ring-brand {codeInput ? 'text-white' : 'text-white/30'}"
        >
          {codeInput || 'Code (K7M-2P9) or 6-digit PIN'}
        </button>
      {/if}
      <button id="wt-code-join" data-focusable data-focus-self onclick={joinByCode} class={bigBtn}>Join</button>
    </div>
    {#if keyboardOpen}
      <div id="wt-code-keyboard" class="mt-4"><OnScreenKeyboard value={codeInput} onchange={(v) => (codeInput = formatCode(v))} /></div>
    {:else}
      <p class="mt-2.5 max-w-md text-xs text-white/40">
        Enter a room code for online rooms, or a 6-digit PIN for nearby offline rooms (host must tap Accept).
      </p>
    {/if}
    {#if hint}<p class="mt-3 text-sm text-red-300">{hint}</p>{/if}
  {:else}
    <h1 class="mb-10 text-3xl font-black">Watch Together</h1>
    <div class="flex gap-8">
      {@render tile(
        'wt-host',
        'broadcast',
        startingHost ? 'Starting…' : 'Host',
        isOnline ? 'Start a room' : cacheAvailable ? 'Start an offline room' : 'Connect to host',
        host
      )}
      {@render tile('wt-join', 'user-plus', 'Join', 'Find a room', () => goto('/watch-together?join'))}
    </div>
    {#if hint}<p class="mt-6 max-w-md text-sm text-red-300">{hint}</p>{/if}
  {/if}
</div>

{#snippet setting(id: string, title: string, sub: string, on: boolean | null, onclick: () => void, dim = false)}
  <button
    {id}
    type="button"
    data-focusable
    data-focus-self
    data-left="#{id}"
    {onclick}
    class="flex w-full items-center justify-between gap-4 rounded-lg px-3.5 py-3 text-left outline-none transition-colors duration-100 select:bg-white/[0.12]"
  >
    <span class="min-w-0">
      <span class="block text-[15px] font-bold {dim ? 'text-white/45' : 'text-white/85'}">{title}</span>
      <span class="mt-0.5 block text-xs font-medium text-white/40">{sub}</span>
    </span>
    {#if on === null}
      <Icon name="chevron-right" size={18} />
    {:else}
      <span class="relative h-6 w-11 shrink-0 rounded-full transition-colors {on ? 'bg-brand' : 'bg-surface-3'} {dim ? 'opacity-40' : ''}">
        <span class="absolute top-0.5 h-5 w-5 rounded-full bg-white transition-all {on ? 'left-[1.375rem]' : 'left-0.5'}"></span>
      </span>
    {/if}
  </button>
{/snippet}

{#if drawerShown}
  <div class="fixed inset-0 z-40 flex justify-end" transition:fade={{ duration: 150 }}>
    <button type="button" tabindex="-1" aria-label="Close room settings" onclick={closeSettings} class="flex-1 cursor-default bg-black/60 backdrop-blur-[2px]"></button>
    <aside id="wt-room-settings" class="flex h-full w-[400px] max-w-[92vw] flex-col bg-[#141519] shadow-2xl" transition:fly={{ x: 400, duration: 180, easing: cubicOut }}>
      <div class="px-6 pb-3 pt-8">
        <div class="mb-1 text-xs font-bold uppercase tracking-wider text-brand">Room settings</div>
        <div class="text-xl font-bold leading-snug text-white">{$watchTogether.proximity ? 'Private nearby room' : 'Your room'}</div>
      </div>
      <div class="flex-1 space-y-1 overflow-y-auto px-3 pb-6">
        {#if cacheAvailable || streamOn}
          {@render setting(
            'wt-set-stream',
            'Stream over Wi-Fi',
            streamOn
              ? 'Everyone nearby is watching your screen'
              : setupDue
                ? $downloads.setupBusy
                  ? 'Setting up…'
                  : 'Set up to share your screen with friends on Wi-Fi'
                : streamAvailable
                  ? 'Everyone nearby watches your screen instead of their own account'
                  : hasOnlinePeer
                    ? 'Only available when everyone is on your Wi-Fi'
                    : 'Connect to Wi-Fi to share your screen with friends nearby',
            setupDue && !streamOn ? null : streamOn,
            () => {
              if (setupDue && !streamOn) {
                if (!$downloads.setupBusy) void window.cr?.downloads?.setup?.().then(() => refreshDownloads())
              } else if (streamAvailable) {
                void setHostLanVideoMode(!streamOn)
              }
            },
            !streamAvailable && !setupDue
          )}
        {/if}
        {@render setting(
          'wt-set-host-only',
          'Host-only controls',
          $watchTogether.hostOnly ? 'Only you can play, pause and skip' : 'Anyone in the room can play, pause and skip',
          $watchTogether.hostOnly,
          () => setHostOnly(!$watchTogether.hostOnly)
        )}
        {#if $watchTogether.proximity}
          {@render setting(
            'wt-set-lock',
            'Lock room',
            $watchTogether.locked ? 'No one new can ask to join' : 'New people can ask to join with the PIN',
            $watchTogether.locked,
            () => void setRoomLocked(!$watchTogether.locked)
          )}
          {@render setting(
            'wt-set-room-type',
            startingHost ? 'Switching…' : 'Switch to Wi-Fi room',
            'Back to your normal Wi-Fi, with a room code friends can use online',
            null,
            () => {
              closeSettings()
              switchHostRoomType(false)
            }
          )}
        {:else}
          {@render setting(
            'wt-set-security',
            securityTitle,
            securitySub,
            null,
            cycleRoomSecurity
          )}
          {#if cacheAvailable}
            {@render setting(
              'wt-set-room-type',
              'Switch to offline nearby',
              'A private hidden Wi-Fi with a 6-digit PIN that works without internet',
              null,
              () => {
                settingsOpen = false
                confirmOfflineSwitch = true
              }
            )}
          {/if}
        {/if}
        {@render setting(
          'wt-set-kick-all',
          'Kick all viewers',
          $watchTogether.peers.length > 0
            ? `Remove all ${$watchTogether.peers.length} viewer${$watchTogether.peers.length === 1 ? '' : 's'} and revoke stream access`
            : 'No viewers in the room right now',
          null,
          () => ($watchTogether.peers.length > 0 || $watchTogether.pendingRequests.length > 0) && void kickAllPeers(),
          $watchTogether.peers.length === 0 && $watchTogether.pendingRequests.length === 0
        )}
      </div>
    </aside>
  </div>
{/if}

<style>
  .seat-in {
    animation: seat-in 0.4s cubic-bezier(0.2, 1.5, 0.4, 1) both;
  }
  .seat-wait {
    animation: seat-wait 2s ease-in-out infinite;
  }
  .radar::before,
  .radar::after {
    content: '';
    position: absolute;
    inset: 0;
    border-radius: 9999px;
    border: 3px solid rgb(244 117 33 / 0.5);
    animation: radar 2s ease-out infinite;
  }
  .radar::after {
    animation-delay: 1s;
  }
  @keyframes seat-in {
    from {
      opacity: 0;
      transform: scale(0.6);
    }
  }
  @keyframes seat-wait {
    50% {
      opacity: 0.4;
    }
  }
  @keyframes radar {
    from {
      transform: scale(0.4);
      opacity: 1;
    }
    to {
      transform: scale(1.4);
      opacity: 0;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .seat-in,
    .seat-wait,
    .radar::before,
    .radar::after {
      animation: none;
    }
  }
</style>
