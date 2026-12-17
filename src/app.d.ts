// See https://svelte.dev/docs/kit/types#app

type CrResult<T> = { ok: true; data: T } | { ok: false; error: string; authExpired?: boolean }

interface CrBridge {
  version: string
  steam: boolean // launched through Steam (Steam OSK available) vs bare (use in-app keyboard)
  log(m: string): void
  cdm: {
    ready(): Promise<boolean> // settles once the Widevine component check is done (even if it failed)
  }
  quit(): void // quit the app (app.quit() in main)
  resetApp(): Promise<CrResult<{ relaunching: boolean }>> // wipe local data/session and restart (or quit on gamescope)
  openKeyboard?(): void
  onWindowFocus?(cb: (focused: boolean) => void): () => void
  openExternal(url: string): Promise<CrResult<void>>
  setLocale(locale: string): void // content-metadata locale for subsequent api:* calls (follows the display-language pref)
  account: {
    membership(): Promise<CrResult<AccountMembership>>
    onHold(): Promise<CrResult<boolean | null>>
    getPrefs(): Promise<CrResult<CrProfilePrefs>>
    setPrefs(patch: Partial<CrProfilePrefs>): Promise<CrResult<{ ok: true }>>
  }
  auth: {
    login(username: string, password: string): Promise<CrResult<{ authenticated: boolean; account_id?: string; country?: string }>>
    logout(): Promise<CrResult<void>>
    status(): Promise<CrResult<{ authenticated: boolean; offline?: boolean; account_id?: string; country?: string }>>
    profiles(): Promise<CrResult<{ profiles: CrProfile[]; maxProfiles: number; tierMaxProfiles: number }>>
    switchProfile(profile_id: string, passToken?: string): Promise<CrResult<{ profile_id: string; account_id?: string }>>
    createProfile(name: string, avatar: string, wallpaper?: string, teen?: boolean): Promise<CrResult<CrProfile>>
    updateProfile(
      profile_id: string,
      patch: {
        profile_name?: string
        avatar?: string
        wallpaper?: string
        maturity_rating?: 'M2' | 'M3'
        extended_maturity_rating?: ExtendedMaturityRating
      },
      passToken?: string
    ): Promise<CrResult<CrProfile>>
    deleteProfile(profile_id: string): Promise<CrResult<boolean>>
    obtainPassToken(
      credentialType: 'profile_pin' | 'password',
      value: string,
      profileId?: string
    ): Promise<CrResult<string>>
    setProfilePin(profile_id: string, pin: string, passToken: string): Promise<CrResult<boolean>>
    removeProfilePin(profile_id: string, passToken: string): Promise<CrResult<boolean>>
    avatars(locale?: string): Promise<CrResult<{ title: string; avatars: string[] }[]>> // collections of avatar file ids
    wallpapers(locale?: string): Promise<CrResult<{ title: string; wallpapers: string[] }[]>> // collections of wallpaper file ids
  }
  api: {
    home(
      locale?: string
    ): Promise<
      CrResult<{ feed: any; heroCards: any[]; heroItems: any[]; rows: { title: string; link?: string; ids?: string[] }[] }>
    >
    row(desc: { title: string; link?: string; ids?: string[] }, locale?: string): Promise<CrResult<any[]>>
    series(
      id: string,
      locale?: string
    ): Promise<
      CrResult<{
        series: any
        seasons: any[]
        upNext: { id: string; seasonNumber: number; episodeNumber: number; playhead: number; fullyWatched: boolean } | null
      }>
    >
    /** Every season's openings and endings, by the series' AniList id (AnimeThemes.moe). */
    themes(anilistId: number): Promise<CrResult<ThemeGroup[]>>
    heroDetail(
      id: string,
      locale?: string
    ): Promise<
      CrResult<{
        rating: string | null
        isDubbed: boolean
        isSubbed: boolean
        genres: string[]
        upNext: { id: string; seasonNumber: number; episodeNumber: number; playhead: number; fullyWatched: boolean } | null
      }>
    >
    episodes(seasonId: string, locale?: string): Promise<CrResult<any[]>>
    search(query: string, locale?: string): Promise<CrResult<any[]>>
    watchlist(locale?: string): Promise<CrResult<any[]>>
    watchlistCheck(contentId: string, locale?: string): Promise<CrResult<boolean>>
    watchlistAdd(contentId: string, locale?: string): Promise<CrResult<boolean>>
    watchlistRemove(contentId: string, locale?: string): Promise<CrResult<boolean>>
    lists(contentId?: string, locale?: string): Promise<CrResult<CustomList[]>>
    listAdd(listId: string, contentId: string): Promise<CrResult<boolean>>
    listRemove(listId: string, contentId: string): Promise<CrResult<boolean>>
    listCreate(title: string, initialContentId?: string): Promise<CrResult<CustomList>>
    listItems(listId: string, locale?: string): Promise<CrResult<any[]>>
    listDelete(listId: string): Promise<CrResult<boolean>>
    listRename(listId: string, title: string): Promise<CrResult<boolean>>
    browse(
      opts?: { sortBy?: string; type?: string; categories?: string; seasonalTag?: string; n?: number; start?: number },
      locale?: string
    ): Promise<CrResult<any[]>>
    categories(locale?: string): Promise<CrResult<{ id: string; title: string; image?: string }[]>>
    seasons(locale?: string): Promise<CrResult<{ id: string; title: string }[]>>
    history(locale?: string): Promise<CrResult<any[]>>
  }
  device: {
    code(): Promise<CrResult<{
      device_code: string
      user_code: string
      verification_uri: string
      verification_uri_complete: string
      expires_in: number
      interval: number
    }>>
    poll(
      device_code: string
    ): Promise<CrResult<{ status: 'ok' | 'pending' | 'slow_down' | 'expired' | 'error'; error?: string }>>
  }
  player: {
    stream(
      id: string
    ): Promise<
      CrResult<{
        accessToken: string
        contentId: string
        assetId?: string
        videoToken: string
        licenseUrl: string
        manifestUrl: string
        audioLocale?: string
        hardSubs: Record<string, { url: string }>
        versions: { audio_locale: string; guid: string; original?: boolean }[]
        meta: {
          title: string
          seriesId?: string | null
          seriesTitle: string
          seasonId?: string | null
          seasonTitle?: string | null
          seasonNumber: number | null
          seasonSequenceNumber?: number | null
          episodeNumber: number | null
          episodeRaw?: string | null
          sequenceNumber?: number | null
          isClip?: boolean
          isMovie?: boolean
          thumbnail?: string | null
          durationMs: number | null
          maturityRating: string | null
          maturitySystem: string | null
          descriptors: string[]
        }
      }>
    >
    release(contentId: string, videoToken: string): Promise<CrResult<void>>
    setPlayhead(contentId: string, playhead: number): Promise<CrResult<void>>
    markers(
      id: string
    ): Promise<CrResult<{ intro: SkipBlock | null; credits: SkipBlock | null; recap: SkipBlock | null; preview: SkipBlock | null }>>
    nextEpisode(id: string, locale?: string): Promise<CrResult<NextEpisode | null>>
    /** The episode's seek-preview frames (a BIF file), for an episode this player resolved; null when it has none. */
    thumbnails(id: string): Promise<CrResult<Uint8Array | null>>
  }
  update: {
    onAvailable(cb: (d: { version: string }) => void): void
    onProgress(cb: (d: { percent: number }) => void): void
    onDownloaded(cb: (d: { version: string }) => void): void
    onNone(cb: () => void): void
    onState(cb: (d: UpdateState) => void): void
    download(): Promise<void>
    install(): Promise<void>
    check(): Promise<{ available: boolean; version?: string; error?: string }>
    getState(): Promise<UpdateState>
    setChannel(channel: 'stable' | 'dev'): Promise<{ available: boolean; version?: string; error?: string }>
  }
  downloads: {
    snapshot(): Promise<CrResult<DownloadSnapshot>>
    start(
      episodeId: string,
      hint?: DownloadStartHint,
      opts?: DownloadStartOptions
    ): Promise<CrResult<string>>
    cancel(id: string): Promise<CrResult<void>>
    remove(id: string, deleteFile?: boolean): Promise<CrResult<void>>
    clearAll(): Promise<CrResult<number>>
    setPlayhead(id: string, playhead: number): Promise<CrResult<void>>
    mediaUrl(id: string): Promise<CrResult<string>>
    /** Fast moov/mfra seek index for fragmented MP4 cached downloads (null for non-fragmented MP4). */
    mediaIndex?(id: string): Promise<CrResult<OfflineFmp4Index | null>>
    /** Resolves the nearest preceding IDR keyframe fragment index for frame-accurate MSE resume/seek. */
    mediaKeyframe?(id: string, index: number): Promise<CrResult<number>>
    /** Bounded byte range read (<= 4 MiB) for the active offline playback session. */
    mediaRange?(id: string, start: number, end: number): Promise<CrResult<Uint8Array>>
    /** Saved BIF seek-preview thumbnails for a downloaded episode; null when none were saved. */
    thumbnails(id: string): Promise<CrResult<Uint8Array | null>>
    setup(): Promise<CrResult<void>>
    acceptModule(): Promise<CrResult<void>>
    declineModule(): Promise<CrResult<void>>
    setSettings(patch: { dir?: string; maxHeight?: number | null }): Promise<CrResult<DownloadSettings & { moved?: number; failed?: number }>>
    storageLocations(): Promise<CrResult<StorageLocation[]>>
    chooseFolder(): Promise<CrResult<DownloadSettings & { moved?: number; failed?: number }>>
    onChange(cb: (d: DownloadChange) => void): void
  }
  trackers: {
    status(): Promise<CrResult<TrackerStatus>>
    setScope(scope: TrackerScope): Promise<CrResult<TrackerStatus>>
    pairAniList(clientId?: string, viaPhone?: boolean): Promise<CrResult<TrackerAccountStatus>>
    connectAniList(token: string): Promise<CrResult<TrackerAccountStatus>>
    disconnectAniList(): Promise<CrResult<TrackerAccountStatus>>
    pairMal(clientId?: string, viaPhone?: boolean): Promise<CrResult<TrackerAccountStatus>>
    phoneLinkUrl(): Promise<string> // QR target of the phone pairing in progress
    cancelPhone(): Promise<void>
    connectMal(token: string): Promise<CrResult<TrackerAccountStatus>>
    disconnectMal(): Promise<CrResult<TrackerAccountStatus>>
    resolveSeries(seriesId: string, title: string): Promise<CrResult<TrackerSeriesInfo>>
    toggleSeries(provider: 'anilist' | 'mal', seriesId: string, title: string): Promise<CrResult<TrackerSeriesInfo>>
    syncEpisode(seriesId: string, episodeNumber: number | null, meta?: TrackerEpisodeMeta): Promise<CrResult<void>>
  }
  trailer?: {
    /** Fullscreen, over the whole window, with our own controls drawn on it. */
    open(videoId: string, title: string, channel?: string, opts?: { autoplay?: boolean }): Promise<boolean>
    command(cmd: 'toggle' | 'back' | 'forward' | 'show' | 'captions'): void
    close(): void
    onClosed(cb: () => void): () => void
    /** Watch Together: where the open trailer is (null when none is open or before overlay init). */
    state(): Promise<{ t: number; dur: number; paused: boolean; ended: boolean; ready: boolean } | null>
    /** Watch Together: follow the room's play/pause/seek. */
    sync(o: { play?: boolean; seekTo?: number }): void
    /** Watch Together: lock local play/pause/seek in host-only rooms for guests. */
    setLocked(locked: boolean): void
    /** Watch Together: local user play/pause/seek/ready/ended/blocked events from the trailer view. */
    onEvent(
      cb: (
        ev:
          | { type: 'ready'; t: number; dur: number; paused: boolean; ended: boolean }
          | { type: 'play'; t: number; dur: number }
          | { type: 'pause'; t: number; dur: number }
          | { type: 'seek'; t: number; dur: number; paused: boolean }
          | { type: 'ended'; t: number; dur: number }
          | { type: 'blocked' }
      ) => void
    ): () => void
    /** One season's trailer from official international YouTube channels or the season's AniList entry; null when none matches. */
    season(seriesTitle: string, seasonTitle: string, seasonNumber: number, seriesId?: string): Promise<CrResult<SeriesTrailer | null>>
  }
  watchTogether?: {
    hostStart(
      meta: LanRoomMeta,
      opts?: { security?: LanRoomSecurity; requireApproval?: boolean; proximityPin?: string }
    ): Promise<CrResult<{ port: number; ips: string[] }>>
    hostUpdate(patch: Partial<LanRoomMeta>): Promise<CrResult<void>>
    hostSend(peerId: string | null, text: string): Promise<CrResult<void>>
    hostApprovePeer(peerId: string, approve: boolean): Promise<CrResult<{ ok: boolean }>>
    hostSetSecurity(security: LanRoomSecurity): Promise<CrResult<{ security: LanRoomSecurity; openUntil: number | null }>>
    hostKickAll(reason?: string): Promise<CrResult<{ kicked: number }>>
    hostSetLocked(locked: boolean): Promise<CrResult<{ locked: boolean }>>
    hostStop(): Promise<CrResult<void>>
    computeRoomTag(roomCode: string, beaconSalt?: string): Promise<CrResult<{ roomTag: string }>>
    pakeInit(opts?: { pin?: string; roomCode?: string }): Promise<CrResult<{ sessionId: string; pakePub: string; pakeHash: string }>>
    pakeFinish(opts: {
      sessionId: string
      hostPakePub: string
      nonce: string
      ecdhHash: string
    }): Promise<CrResult<{ pakePub: string; authGuest: string; authHost: string; c2sKeyHex: string; s2cKeyHex: string }>>
    scanStart(): Promise<CrResult<NearbyLanRoom[]>>
    scanStop(): Promise<CrResult<void>>
    lanAddresses(): Promise<CrResult<string[]>>
    wifiSecurity(): Promise<CrResult<WifiSecurityInfo>>
    proxStatus(): Promise<CrResult<ProximityWifiStatus>>
    proxHostStart(pin?: string): Promise<CrResult<{ pin: string; status: ProximityWifiStatus }>>
    proxGuestJoin(pin: string): Promise<CrResult<{ pin: string; status: ProximityWifiStatus }>>
    proxStop(): Promise<CrResult<ProximityWifiStatus>>
    liveStart(opts: {
      episodeId: string
      subtitleLocale?: string | null
      startMs?: number
      maxHeight?: number | null
    }): Promise<
      CrResult<{
        sessionId: string
        streamUrl: string
        lanToken: string
        lanStreamKey: string
        baseSecs: number
        durationSecs: number
        width: number
        height: number
        audioLocale: string | null
        subtitleLocale: string | null
      }>
    >
    liveStop(sessionId?: string): Promise<CrResult<void>>
    offlineShareStart(
      id: string,
      startSecs?: number
    ): Promise<CrResult<{ downloadId: string; lanToken: string; lanStreamKey: string; baseSecs: number }>>
    offlineShareStop(): Promise<CrResult<void>>
    wrapStreamKey(keyHex: string, context: string): Promise<CrResult<{ wrapped: string }>>
    unwrapStreamKey(wrapped: string, context: string): Promise<CrResult<{ keyB64: string }>>
    onNearby(cb: (rooms: NearbyLanRoom[]) => void): () => void
    onLanPeerJoin(cb: (d: { peerId: string; ip: string; admittedVia?: 'approved' | 'code' | 'open' }) => void): () => void
    onLanPeerLeave(cb: (d: { peerId: string }) => void): () => void
    onLanPendingJoin(cb: (d: PendingLanJoinRequest) => void): () => void
    onLanPendingClear(cb: (d: { peerId: string }) => void): () => void
    onLanSecurityChanged(cb: (d: { security: LanRoomSecurity; openUntil: number | null }) => void): () => void
    onLanMsg(cb: (d: { peerId: string; text: string }) => void): () => void
  }
}

declare global {
  namespace App {}
  interface Window {
    cr: CrBridge
  }
  type OfflineFmp4Fragment = {
    t: number
    s: number
    e: number
  }
  type OfflineFmp4Index = {
    mime: string
    initEnd: number
    duration: number
    fragments: OfflineFmp4Fragment[]
  }
  type DownloadState = 'queued' | 'preparing' | 'downloading' | 'done' | 'failed' | 'cancelled'
  type DownloadStage = 'manifest' | 'keys' | 'download' | 'mux'
  type DownloadStartHint = {
    title?: string
    seriesTitle?: string
    seriesId?: string | null
    seasonNumber?: number | null
    episodeNumber?: number | null
    thumbnail?: string | null
    durationMs?: number | null
  }
  type DownloadStartOptions = {
    subtitleLocale?: string | null
    audioLocale?: string | null
    explicitGuid?: boolean
  }
  type SavedSubtitle = { locale: string; file: string }
  type DownloadItem = {
    id: string
    episodeId: string
    seriesId?: string | null
    title: string
    description?: string | null
    seriesTitle: string
    seasonId?: string | null
    seasonTitle?: string | null
    seasonNumber: number | null
    seasonSequenceNumber?: number | null
    episodeNumber: number | null
    episodeRaw?: string | null
    sequenceNumber?: number | null
    isMovie?: boolean
    thumbnail?: string | null
    markers?: {
      intro: SkipBlock | null
      credits: SkipBlock | null
      recap: SkipBlock | null
      preview: SkipBlock | null
    } | null
    durationMs?: number | null
    audioLocale?: string | null
    subtitleLocale?: string | null
    subtitles?: SavedSubtitle[]
    state: DownloadState
    stage?: DownloadStage | null
    received: number
    total: number | null
    bytesPerSecond: number | null
    height: number | null
    file: string | null
    fileSize?: number | null
    playhead?: number
    error: string | null
    authExpired: boolean
    addedAt: number
  }
  /** Widevine and/or app-private FFmpeg waiting for the user's consent to download and set up. */
  type ModuleConsent = {
    version: string
    browserCopy: string | null
    needsWidevine?: boolean
    needsFfmpeg?: boolean
    ffmpegSizeMb?: number | null
  }
  type SetupProgress = { stage: 'widevine' | 'ffmpeg'; received: number; total: number | null }
  type CustomList = { id: string; title: string; total: number; hasItem: boolean }
  type TrackerScope = 'profile' | 'account'
  type TrackerAccountStatus = {
    connected: boolean
    user: string | null
    clientId: string
    redirectUri: string
  }
  type TrackerStatus = {
    scope: TrackerScope
    isPrimary: boolean
    canManageAccounts: boolean
    anilist: TrackerAccountStatus
    mal: TrackerAccountStatus
  }
  type TrackerEpisodeMeta = {
    seriesTitle?: string | null
    seasonId?: string | null
    seasonTitle?: string | null
    seasonNumber?: number | null
    seasonSequenceNumber?: number | null
    episodeRaw?: string | null
    sequenceNumber?: number | null
    episodeTitle?: string | null
    durationMs?: number | null
    isClip?: boolean
    isMovie?: boolean
    watchedAt?: number
  }
  /** One opening or ending (electron/cr/animeThemes.ts); `video` is a WebM on v.animethemes.moe. */
  type ThemeSong = {
    slug: string
    type: 'OP' | 'ED'
    sequence: number
    title: string
    artists: string[]
    episodes: string | null
    spoiler: boolean
    video: string
    /** kara.moe's karaoke version (lyrics burned in), an MP4 on kara.moe/hardsubs */
    karaoke: string | null
  }
  type ThemeGroup = { title: string; year: number | null; anilistId: number | null; themes: ThemeSong[] }
  type SeriesTrailer = {
    id: string
    site: 'youtube'
    url: string
    thumbnail: string | null
    title?: string | null
    channel?: string | null
  }
  type TrackerSeriesInfo = {
    seriesId: string
    anilistId: number | null
    malId: number | null
    anilistUrl: string | null
    malUrl: string | null
    trackedAniList: boolean
    trackedMal: boolean
    anilistConnected: boolean
    malConnected: boolean
    episodes: number | null
    trailer: SeriesTrailer | null
  }
  /** What the downloader says about the build and the machine. */
  type ToolStatus = {
    engines: string[]
    module: { supported: boolean; browserCopy: string | null; installed: string | null; consented: boolean }
    ffmpeg: string | null
  }
  type DownloadSettings = { dir: string; maxHeight: number | null } // null: the tallest rung there is
  type StorageLocation = { label: string; path: string; freeBytes: number | null; kind: 'internal' | 'sd' | 'external' | 'custom' }
  type DownloadSnapshot = {
    available: boolean
    used?: boolean
    tool: ToolStatus | null
    settings: DownloadSettings
    items: DownloadItem[]
    consent: ModuleConsent | null
    canInstallFfmpeg?: boolean
    setupBusy?: boolean
    setupError?: string | null
    setupProgress?: SetupProgress | null
    diskFreeBytes?: number | null
    cacheBytes?: number
    series?: Record<string, OfflineSeries>
  }
  /** A downloaded series' text and art (art as offline vault URLs), for its page offline. */
  type OfflineSeries = {
    id: string
    title: string
    description: string
    seasons: { number: number; title: string }[]
    poster: string | null
    background: string | null
  }
  /** What the main process sends while downloads run. */
  type DownloadChange = Partial<DownloadSnapshot> & { items: DownloadItem[]; consent: ModuleConsent | null; settings: DownloadSettings }
  type UpdateState = {
    channel: 'stable' | 'dev'
    lastChecked: number | null
    lastUpdated: { version: string; at: number } | null
    currentVersion: string
    packaged: boolean
  }
  type AccountMembership = {
    premium: boolean | null
    benefits: string[]
    planName?: string | null
    planType?: string | null
    status?: string | null
    biller?: string | null
    nextRenewalDate?: string | null
    concurrentStreams?: number | null
    perks?: string[]
    email?: string | null
    emailVerified?: boolean | null
    username?: string | null
    profileName?: string | null
    avatar?: string | null
    createdAt?: string | null
    subscriptionCountry?: string | null
  }
  type ExtendedMaturityRating = Partial<Record<'UN' | 'BR' | 'IN' | 'AU', string>>
  type CrProfilePrefs = {
    audioLanguage: string
    subtitleLanguage: string
    displayLanguage: string
    matureContent: boolean
    closedCaptions: boolean
    audioDescription: boolean
    extendedMaturityRating?: ExtendedMaturityRating
    profileId?: string
    profileType?: string
    country?: string
  }
  type SkipBlock = { start: number; end: number; type?: string }
  type LanRoomSecurity = 'open' | 'code' | 'approval' | 'code-approval'
  type WifiSecurityInfo = { openWifi: boolean; ssid: string | null; security: string }
  type LanRoomMeta = {
    roomCode: string
    roomTag?: string
    beaconSalt?: string
    hostId: string
    hostName: string
    hostAvatar: string
    title: string
    episodeLabel: string
    videoShare: boolean
    peers: number
    security?: LanRoomSecurity
    proximity?: boolean
    requireApproval?: boolean
    locked?: boolean
  }
  type NearbyLanRoom = LanRoomMeta & {
    ip: string
    port: number
    lastSeen: number
  }
  type PendingLanJoinRequest = {
    peerId: string
    ip: string
    name: string
    avatar: string | null
    requestedAt: number
    verifyCode: string
  }
  type ProximityWifiStatus = {
    active: boolean
    role: 'host' | 'guest' | null
    platform: string
    supportedHost: boolean
    supportedGuest: boolean
    hiddenSsid: boolean
    iface: string | null
    ips: string[]
  }
  type CrProfile = {
    profile_id: string
    profile_name?: string
    username?: string
    avatar?: string
    wallpaper?: string
    is_selected?: boolean
    is_primary?: boolean
    is_pin_protected?: boolean
    can_switch?: boolean
    profile_type?: string
    maturity_rating?: string
    extended_maturity_rating?: ExtendedMaturityRating
  }
  type NextEpisode = {
    id: string
    title: string
    seriesTitle: string
    seasonNumber: number | null
    episodeNumber: number | null
    durationMs: number | null
    description: string
    thumbnail: string | null
  }
}

export {}
