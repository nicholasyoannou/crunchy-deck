import { contextBridge, ipcRenderer } from 'electron'

// Steam exports these into the env when it launches the app; their presence means the Steam
// on-screen keyboard + Steam Input are available. Absent -> use the in-app keyboard failover.
const env = (typeof process !== 'undefined' && process.env) || {}
const launchedViaSteam = !!(
  env.SteamEnv ||
  env.SteamGameId ||
  env.SteamAppId ||
  env.SteamClientLaunch ||
  env.SteamOverlayGameId
)

// The content-metadata locale used by every api:* call when the caller doesn't pass one. Defaults to
// en-US until the renderer learns the current profile's display-language pref and calls setLocale, so
// titles/descriptions come back in the chosen language.
let appLocale = 'en-US'

contextBridge.exposeInMainWorld('cr', {
  version: process.versions.electron,
  steam: launchedViaSteam,
  log: (m: string) => ipcRenderer.send('cr:log', m),
  quit: () => ipcRenderer.send('app:quit'),
  resetApp: () => ipcRenderer.invoke('app:reset'),
  openKeyboard: () => ipcRenderer.send('app:openKeyboard'),
  onWindowFocus: (cb: (focused: boolean) => void) => {
    const listener = (_e: unknown, focused: boolean) => cb(!!focused)
    ipcRenderer.on('app:windowFocus', listener)
    return () => ipcRenderer.removeListener('app:windowFocus', listener)
  },
  openExternal: (url: string) => ipcRenderer.invoke('app:openExternal', { url }),
  cdm: {
    ready: () => ipcRenderer.invoke('cdm:ready')
  },
  setLocale: (l: string) => {
    if (l) appLocale = l
  },
  auth: {
    login: (username: string, password: string) => ipcRenderer.invoke('auth:login', { username, password }),
    logout: () => ipcRenderer.invoke('auth:logout'),
    status: () => ipcRenderer.invoke('auth:status'),
    profiles: () => ipcRenderer.invoke('auth:profiles'),
    switchProfile: (profile_id: string, passToken?: string) =>
      ipcRenderer.invoke('auth:switchProfile', { profile_id, passToken }),
    createProfile: (name: string, avatar: string, wallpaper?: string, teen?: boolean) =>
      ipcRenderer.invoke('auth:createProfile', { name, avatar, wallpaper, teen }),
    updateProfile: (
      profile_id: string,
      patch: {
        profile_name?: string
        avatar?: string
        wallpaper?: string
        maturity_rating?: 'M2' | 'M3'
        extended_maturity_rating?: Partial<Record<'UN' | 'BR' | 'IN' | 'AU', string>>
      },
      passToken?: string
    ) => ipcRenderer.invoke('auth:updateProfile', { profile_id, patch, passToken }),
    deleteProfile: (profile_id: string) => ipcRenderer.invoke('auth:deleteProfile', { profile_id }),
    obtainPassToken: (credentialType: 'profile_pin' | 'password', value: string, profileId?: string) =>
      ipcRenderer.invoke('auth:obtainPassToken', { credentialType, value, profileId }),
    setProfilePin: (profile_id: string, pin: string, passToken: string) =>
      ipcRenderer.invoke('auth:setProfilePin', { profile_id, pin, passToken }),
    removeProfilePin: (profile_id: string, passToken: string) =>
      ipcRenderer.invoke('auth:removeProfilePin', { profile_id, passToken }),
    avatars: (locale = appLocale) => ipcRenderer.invoke('auth:avatars', { locale }),
    wallpapers: (locale = appLocale) => ipcRenderer.invoke('auth:wallpapers', { locale })
  },
  account: {
    membership: () => ipcRenderer.invoke('account:membership'),
    onHold: () => ipcRenderer.invoke('account:onHold'),
    getPrefs: () => ipcRenderer.invoke('account:getPrefs'),
    setPrefs: (patch: Record<string, unknown>) => ipcRenderer.invoke('account:setPrefs', { patch })
  },
  api: {
    home: (locale = appLocale) => ipcRenderer.invoke('api:home', { locale }),
    row: (desc: { title: string; link?: string; ids?: string[] }, locale = appLocale) =>
      ipcRenderer.invoke('api:row', { desc, locale }),
    series: (id: string, locale = appLocale) => ipcRenderer.invoke('api:series', { id, locale }),
    heroDetail: (id: string, locale = appLocale) => ipcRenderer.invoke('api:heroDetail', { id, locale }),
    themes: (anilistId: number) => ipcRenderer.invoke('api:themes', { anilistId }),
    episodes: (seasonId: string, locale = appLocale) => ipcRenderer.invoke('api:episodes', { seasonId, locale }),
    search: (query: string, locale = appLocale) => ipcRenderer.invoke('api:search', { query, locale }),
    watchlist: (locale = appLocale) => ipcRenderer.invoke('api:watchlist', { locale }),
    watchlistCheck: (contentId: string, locale = appLocale) => ipcRenderer.invoke('api:watchlistCheck', { contentId, locale }),
    watchlistAdd: (contentId: string, locale = appLocale) => ipcRenderer.invoke('api:watchlistAdd', { contentId, locale }),
    watchlistRemove: (contentId: string, locale = appLocale) => ipcRenderer.invoke('api:watchlistRemove', { contentId, locale }),
    lists: (contentId?: string, locale = appLocale) => ipcRenderer.invoke('api:lists', { contentId, locale }),
    listAdd: (listId: string, contentId: string) => ipcRenderer.invoke('api:listAdd', { listId, contentId }),
    listRemove: (listId: string, contentId: string) => ipcRenderer.invoke('api:listRemove', { listId, contentId }),
    listCreate: (title: string, initialContentId?: string) => ipcRenderer.invoke('api:listCreate', { title, initialContentId }),
    listItems: (listId: string, locale = appLocale) => ipcRenderer.invoke('api:listItems', { listId, locale }),
    listDelete: (listId: string) => ipcRenderer.invoke('api:listDelete', { listId }),
    listRename: (listId: string, title: string) => ipcRenderer.invoke('api:listRename', { listId, title }),
    browse: (
      opts: { sortBy?: string; type?: string; categories?: string; seasonalTag?: string; n?: number; start?: number } = {},
      locale = appLocale
    ) => ipcRenderer.invoke('api:browse', { opts, locale }),
    categories: (locale = appLocale) => ipcRenderer.invoke('api:categories', { locale }),
    seasons: (locale = appLocale) => ipcRenderer.invoke('api:seasons', { locale }),
    history: (locale = appLocale) => ipcRenderer.invoke('api:history', { locale })
  },
  device: {
    code: () => ipcRenderer.invoke('device:code'),
    poll: (device_code: string) => ipcRenderer.invoke('device:poll', { device_code })
  },
  player: {
    stream: (id: string) => ipcRenderer.invoke('api:stream', { id }),
    release: (contentId: string, videoToken: string) => ipcRenderer.invoke('api:streamRelease', { contentId, videoToken }),
    setPlayhead: (contentId: string, playhead: number) => ipcRenderer.invoke('api:playhead', { contentId, playhead }),
    markers: (id: string) => ipcRenderer.invoke('api:skipMarkers', { id }),
    thumbnails: (id: string) => ipcRenderer.invoke('api:thumbnails', { id }),
    nextEpisode: (id: string, locale = appLocale) => ipcRenderer.invoke('api:nextEpisode', { id, locale })
  },
  update: {
    onAvailable: (cb: (d: { version: string }) => void) => ipcRenderer.on('update:available', (_e, d) => cb(d)),
    onProgress: (cb: (d: { percent: number }) => void) => ipcRenderer.on('update:progress', (_e, d) => cb(d)),
    onDownloaded: (cb: (d: { version: string }) => void) => ipcRenderer.on('update:downloaded', (_e, d) => cb(d)),
    onNone: (cb: () => void) => ipcRenderer.on('update:none', () => cb()),
    onState: (cb: (d: any) => void) => ipcRenderer.on('update:state', (_e, d) => cb(d)),
    download: () => ipcRenderer.invoke('update:download'),
    install: () => ipcRenderer.invoke('update:install'),
    check: () => ipcRenderer.invoke('update:check'),
    getState: () => ipcRenderer.invoke('update:getState'),
    setChannel: (channel: 'stable' | 'dev') => ipcRenderer.invoke('update:setChannel', channel)
  },
  downloads: {
    snapshot: () => ipcRenderer.invoke('downloads:snapshot'),
    start: (episodeId: string, hint?: Record<string, unknown>, opts?: Record<string, unknown>) =>
      ipcRenderer.invoke('downloads:start', { episodeId, hint, opts }),
    cancel: (id: string) => ipcRenderer.invoke('downloads:cancel', { id }),
    remove: (id: string, deleteFile = false) => ipcRenderer.invoke('downloads:remove', { id, deleteFile }),
    clearAll: () => ipcRenderer.invoke('downloads:clearAll'),
    setPlayhead: (id: string, playhead: number) => ipcRenderer.invoke('downloads:setPlayhead', { id, playhead }),
    mediaUrl: (id: string) => ipcRenderer.invoke('downloads:mediaUrl', { id }),
    mediaIndex: (id: string) => ipcRenderer.invoke('downloads:mediaIndex', { id }),
    mediaKeyframe: (id: string, index: number) => ipcRenderer.invoke('downloads:mediaKeyframe', { id, index }),
    mediaRange: (id: string, start: number, end: number) => ipcRenderer.invoke('downloads:mediaRange', { id, start, end }),
    thumbnails: (id: string) => ipcRenderer.invoke('downloads:thumbnails', { id }),
    setup: () => ipcRenderer.invoke('downloads:setup'),
    acceptModule: () => ipcRenderer.invoke('downloads:acceptModule'),
    declineModule: () => ipcRenderer.invoke('downloads:declineModule'),
    setSettings: (patch: { dir?: string; maxHeight?: number | null }) => ipcRenderer.invoke('downloads:setSettings', { patch }),
    storageLocations: () => ipcRenderer.invoke('downloads:storageLocations'),
    chooseFolder: () => ipcRenderer.invoke('downloads:chooseFolder'),
    onChange: (cb: (d: any) => void) => ipcRenderer.on('downloads:changed', (_e, d) => cb(d))
  },
  trackers: {
    status: () => ipcRenderer.invoke('trackers:status'),
    setScope: (scope: 'profile' | 'account') => ipcRenderer.invoke('trackers:setScope', { scope }),
    pairAniList: (clientId?: string, viaPhone?: boolean) => ipcRenderer.invoke('trackers:pairAniList', { clientId, viaPhone }),
    connectAniList: (token: string) => ipcRenderer.invoke('trackers:connectAniList', { token }),
    disconnectAniList: () => ipcRenderer.invoke('trackers:disconnectAniList'),
    pairMal: (clientId?: string, viaPhone?: boolean) => ipcRenderer.invoke('trackers:pairMal', { clientId, viaPhone }),
    phoneLinkUrl: () => ipcRenderer.invoke('trackers:phoneLinkUrl'),
    cancelPhone: () => ipcRenderer.invoke('trackers:cancelPhone'),
    connectMal: (token: string) => ipcRenderer.invoke('trackers:connectMal', { token }),
    disconnectMal: () => ipcRenderer.invoke('trackers:disconnectMal'),
    resolveSeries: (seriesId: string, title: string) => ipcRenderer.invoke('trackers:resolveSeries', { seriesId, title }),
    toggleSeries: (provider: 'anilist' | 'mal', seriesId: string, title: string) =>
      ipcRenderer.invoke('trackers:toggleSeries', { provider, seriesId, title }),
    syncEpisode: (seriesId: string, episodeNumber: number | null, meta?: Record<string, unknown>) =>
      ipcRenderer.invoke('trackers:syncEpisode', { seriesId, episodeNumber, meta })
  },
  trailer: {
    open: (videoId: string, title: string, channel?: string, opts?: { autoplay?: boolean }) =>
      ipcRenderer.invoke('trailer:open', { videoId, title, channel, autoplay: opts?.autoplay }),
    command: (cmd: 'toggle' | 'back' | 'forward' | 'show' | 'captions') => ipcRenderer.send('trailer:command', cmd),
    close: () => ipcRenderer.send('trailer:close'),
    state: () => ipcRenderer.invoke('trailer:state'),
    sync: (o: { play?: boolean; seekTo?: number }) => ipcRenderer.send('trailer:sync', o),
    setLocked: (locked: boolean) => ipcRenderer.send('trailer:lock', locked),
    onEvent: (cb: (ev: any) => void) => {
      const h = (_e: unknown, ev: any) => cb(ev)
      ipcRenderer.on('trailer:event', h)
      return () => ipcRenderer.removeListener('trailer:event', h)
    },
    season: (seriesTitle: string, seasonTitle: string, seasonNumber: number, seriesId?: string) =>
      ipcRenderer.invoke('trailer:season', { seriesTitle, seasonTitle, seasonNumber, seriesId }),
    onClosed: (cb: () => void) => {
      const handler = () => cb()
      ipcRenderer.on('trailer:closed', handler)
      return () => ipcRenderer.removeListener('trailer:closed', handler)
    }
  },
  watchTogether: {
    hostStart: (
      meta: Record<string, unknown>,
      opts?: { security?: 'open' | 'code' | 'approval' | 'code-approval'; requireApproval?: boolean; proximityPin?: string }
    ) =>
      ipcRenderer.invoke('wt:hostStart', { meta, security: opts?.security, requireApproval: opts?.requireApproval, proximityPin: opts?.proximityPin }),
    hostUpdate: (patch: Record<string, unknown>) => ipcRenderer.invoke('wt:hostUpdate', { patch }),
    hostSend: (peerId: string | null, text: string) => ipcRenderer.invoke('wt:hostSend', { peerId, text }),
    hostApprovePeer: (peerId: string, approve: boolean) => ipcRenderer.invoke('wt:hostApprovePeer', { peerId, approve }),
    hostSetSecurity: (security: 'open' | 'code' | 'approval' | 'code-approval') => ipcRenderer.invoke('wt:hostSetSecurity', { security }),
    hostKickAll: (reason?: string) => ipcRenderer.invoke('wt:hostKickAll', { reason }),
    hostSetLocked: (locked: boolean) => ipcRenderer.invoke('wt:hostSetLocked', { locked }),
    hostStop: () => ipcRenderer.invoke('wt:hostStop'),
    computeRoomTag: (roomCode: string, beaconSalt?: string) => ipcRenderer.invoke('wt:computeRoomTag', { roomCode, beaconSalt }),
    pakeInit: (opts?: { pin?: string; roomCode?: string }) => ipcRenderer.invoke('wt:pakeInit', opts ?? {}),
    pakeFinish: (opts: { sessionId: string; hostPakePub: string; nonce: string; ecdhHash: string }) =>
      ipcRenderer.invoke('wt:pakeFinish', opts),
    scanStart: () => ipcRenderer.invoke('wt:scanStart'),
    scanStop: () => ipcRenderer.invoke('wt:scanStop'),
    lanAddresses: () => ipcRenderer.invoke('wt:lanAddresses'),
    wifiSecurity: () => ipcRenderer.invoke('wt:wifiSecurity'),
    proxStatus: () => ipcRenderer.invoke('wt:proxStatus'),
    proxHostStart: (pin?: string) => ipcRenderer.invoke('wt:proxHostStart', { pin }),
    proxGuestJoin: (pin: string) => ipcRenderer.invoke('wt:proxGuestJoin', { pin }),
    proxStop: () => ipcRenderer.invoke('wt:proxStop'),
    liveStart: (opts: { episodeId: string; subtitleLocale?: string | null; startMs?: number; maxHeight?: number | null }) =>
      ipcRenderer.invoke('wt:liveStart', opts),
    liveStop: (sessionId?: string) => ipcRenderer.invoke('wt:liveStop', { sessionId }),
    offlineShareStart: (id: string, startSecs?: number) => ipcRenderer.invoke('wt:offlineShareStart', { id, startSecs }),
    offlineShareStop: () => ipcRenderer.invoke('wt:offlineShareStop'),
    wrapStreamKey: (keyHex: string, context: string) => ipcRenderer.invoke('wt:wrapStreamKey', { keyHex, context }),
    unwrapStreamKey: (wrapped: string, context: string) => ipcRenderer.invoke('wt:unwrapStreamKey', { wrapped, context }),
    onNearby: (cb: (rooms: any[]) => void) => {
      const h = (_e: unknown, rooms: any[]) => cb(rooms)
      ipcRenderer.on('wt:nearby', h)
      return () => ipcRenderer.removeListener('wt:nearby', h)
    },
    onLanPeerJoin: (cb: (d: { peerId: string; ip: string; admittedVia?: 'approved' | 'code' | 'open' }) => void) => {
      const h = (_e: unknown, d: { peerId: string; ip: string; admittedVia?: 'approved' | 'code' | 'open' }) => cb(d)
      ipcRenderer.on('wt:lanPeerJoin', h)
      return () => ipcRenderer.removeListener('wt:lanPeerJoin', h)
    },
    onLanPeerLeave: (cb: (d: { peerId: string }) => void) => {
      const h = (_e: unknown, d: { peerId: string }) => cb(d)
      ipcRenderer.on('wt:lanPeerLeave', h)
      return () => ipcRenderer.removeListener('wt:lanPeerLeave', h)
    },
    onLanPendingJoin: (
      cb: (d: { peerId: string; ip: string; name: string; avatar: string | null; requestedAt: number; verifyCode: string }) => void
    ) => {
      const h = (
        _e: unknown,
        d: { peerId: string; ip: string; name: string; avatar: string | null; requestedAt: number; verifyCode: string }
      ) => cb(d)
      ipcRenderer.on('wt:lanPendingJoin', h)
      return () => ipcRenderer.removeListener('wt:lanPendingJoin', h)
    },
    onLanPendingClear: (cb: (d: { peerId: string }) => void) => {
      const h = (_e: unknown, d: { peerId: string }) => cb(d)
      ipcRenderer.on('wt:lanPendingClear', h)
      return () => ipcRenderer.removeListener('wt:lanPendingClear', h)
    },
    onLanSecurityChanged: (cb: (d: { security: 'open' | 'code' | 'approval' | 'code-approval'; openUntil: number | null }) => void) => {
      const h = (_e: unknown, d: { security: 'open' | 'code' | 'approval' | 'code-approval'; openUntil: number | null }) => cb(d)
      ipcRenderer.on('wt:lanSecurityChanged', h)
      return () => ipcRenderer.removeListener('wt:lanSecurityChanged', h)
    },
    onLanMsg: (cb: (d: { peerId: string; text: string }) => void) => {
      const h = (_e: unknown, d: { peerId: string; text: string }) => cb(d)
      ipcRenderer.on('wt:lanMsg', h)
      return () => ipcRenderer.removeListener('wt:lanMsg', h)
    }
  }
})
