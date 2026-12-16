import { ipcMain, shell } from 'electron'
import {
  login,
  logout,
  status,
  getProfiles,
  switchProfile,
  createProfile,
  updateProfile,
  deleteProfile,
  obtainPassToken,
  setProfilePin,
  removeProfilePin,
  getAvatars,
  getWallpapers,
  type ProfilePatch
} from './cr/auth.js'
import { loadHome, loadRow, type RowDescriptor } from './cr/home.js'
import { loadSeries, loadEpisodes, loadHeroDetail } from './cr/series.js'
import { loadSearch } from './cr/search.js'
import { loadWatchlist, checkWatchlist, addWatchlist, removeWatchlist } from './cr/watchlist.js'
import {
  loadCustomLists,
  loadCustomListItems,
  addToCustomList,
  removeFromCustomList,
  createCustomList,
  deleteCustomList,
  renameCustomList
} from './cr/lists.js'
import {
  getTrackerStatus,
  setTrackerScope,
  phoneLinkUrl,
  cancelPhonePairing,
  pairAniList,
  connectAniListToken,
  disconnectAniList,
  pairMal,
  connectMalToken,
  disconnectMal,
  resolveSeriesTracker,
  resolveSeasonTrailer,
  toggleTrackSeries,
  syncTrackerEpisode,
  type EpisodeSyncContext,
  type TrackerScope
} from './cr/trackers.js'
import { loadBrowse, type BrowseOpts } from './cr/browse.js'
import { loadCategories } from './cr/categories.js'
import { loadSeasons } from './cr/seasons.js'
import { fetchSeriesThemes } from './cr/animeThemes.js'
import { loadHistory } from './cr/history.js'
import { resolveStream, releaseStream, setPlayhead, loadThumbnails } from './cr/stream.js'
import { skipMarkers, nextEpisode } from './cr/markers.js'
import { requestDeviceCode, pollDeviceToken } from './cr/device.js'
import { getMembership, getProfilePrefs, setProfilePrefs, subscriptionOnHold, type ProfilePrefsPatch } from './cr/account.js'

type Result<T> = { ok: true; data: T } | { ok: false; error: string; authExpired?: boolean }

export async function wrap<T>(fn: () => Promise<T>): Promise<Result<T>> {
  try {
    return { ok: true, data: await fn() }
  } catch (e: any) {
    const msg = String(e?.message ?? e)
    const authExpired = e?.status === 401 || /not_authenticated|invalid_grant|unauthorized/i.test(msg)
    return { ok: false, error: msg, authExpired }
  }
}

export function registerIpc() {
  ipcMain.on('cr:log', (_e, m) => console.log('[renderer]', String(m).slice(0, 1800)))
  ipcMain.handle('auth:login', (_e, { username, password }) => wrap(() => login(username, password)))
  ipcMain.handle('auth:logout', () => wrap(async () => logout()))
  ipcMain.handle('auth:status', () => wrap(() => status()))
  ipcMain.handle('auth:profiles', () => wrap(() => getProfiles()))
  ipcMain.handle(
    'auth:createProfile',
    (_e, { name, avatar, wallpaper, teen }: { name: string; avatar: string; wallpaper?: string; teen?: boolean }) =>
      wrap(() => createProfile(name, avatar, wallpaper, teen === true))
  )
  ipcMain.handle(
    'auth:updateProfile',
    (_e, { profile_id, patch, passToken }: { profile_id: string; patch: ProfilePatch; passToken?: string }) =>
      wrap(() => updateProfile(profile_id, patch, passToken))
  )
  ipcMain.handle('auth:deleteProfile', (_e, { profile_id }: { profile_id: string }) =>
    wrap(() => deleteProfile(profile_id))
  )
  ipcMain.handle(
    'auth:obtainPassToken',
    (
      _e,
      {
        credentialType,
        value,
        profileId
      }: { credentialType: 'profile_pin' | 'password'; value: string; profileId?: string }
    ) => wrap(() => obtainPassToken({ credentialType, value, profileId }))
  )
  ipcMain.handle(
    'auth:setProfilePin',
    (_e, { profile_id, pin, passToken }: { profile_id: string; pin: string; passToken: string }) =>
      wrap(() => setProfilePin(profile_id, pin, passToken))
  )
  ipcMain.handle('auth:removeProfilePin', (_e, { profile_id, passToken }: { profile_id: string; passToken: string }) =>
    wrap(() => removeProfilePin(profile_id, passToken))
  )
  ipcMain.handle('auth:avatars', (_e, { locale }: { locale?: string }) => wrap(() => getAvatars(locale)))
  ipcMain.handle('auth:wallpapers', (_e, { locale }: { locale?: string }) => wrap(() => getWallpapers(locale)))
  ipcMain.handle('auth:switchProfile', (_e, { profile_id, passToken }: { profile_id: string; passToken?: string }) =>
    wrap(() => switchProfile(profile_id, passToken))
  )
  ipcMain.handle('account:membership', () => wrap(() => getMembership()))
  ipcMain.handle('account:onHold', () => wrap(() => subscriptionOnHold()))
  ipcMain.handle('account:getPrefs', () => wrap(() => getProfilePrefs()))
  ipcMain.handle('account:setPrefs', (_e, { patch }: { patch: ProfilePrefsPatch }) => wrap(() => setProfilePrefs(patch)))
  ipcMain.handle('api:home', (_e, { locale }: { locale?: string }) => wrap(() => loadHome(locale)))
  ipcMain.handle('api:row', (_e, { desc, locale }: { desc: RowDescriptor; locale?: string }) => wrap(() => loadRow(desc, locale)))
  ipcMain.handle('api:series', (_e, { id, locale }: { id: string; locale?: string }) => wrap(() => loadSeries(id, locale)))
  ipcMain.handle('api:themes', (_e, { anilistId }: { anilistId: number }) => wrap(() => fetchSeriesThemes(anilistId)))
  ipcMain.handle('api:heroDetail', (_e, { id, locale }: { id: string; locale?: string }) => wrap(() => loadHeroDetail(id, locale)))
  ipcMain.handle('api:episodes', (_e, { seasonId, locale }: { seasonId: string; locale?: string }) => wrap(() => loadEpisodes(seasonId, locale)))
  ipcMain.handle('api:search', (_e, { query, locale }: { query: string; locale?: string }) => wrap(() => loadSearch(query, locale)))
  ipcMain.handle('api:watchlist', (_e, { locale }: { locale?: string }) => wrap(() => loadWatchlist(locale)))
  ipcMain.handle('api:watchlistCheck', (_e, { contentId, locale }: { contentId: string; locale?: string }) => wrap(() => checkWatchlist(contentId, locale)))
  ipcMain.handle('api:watchlistAdd', (_e, { contentId, locale }: { contentId: string; locale?: string }) => wrap(() => addWatchlist(contentId, locale)))
  ipcMain.handle('api:watchlistRemove', (_e, { contentId, locale }: { contentId: string; locale?: string }) => wrap(() => removeWatchlist(contentId, locale)))
  ipcMain.handle('api:browse', (_e, { opts, locale }: { opts?: BrowseOpts; locale?: string }) => wrap(() => loadBrowse(opts, locale)))
  ipcMain.handle('api:categories', (_e, { locale }: { locale?: string }) => wrap(() => loadCategories(locale)))
  ipcMain.handle('api:seasons', (_e, { locale }: { locale?: string }) => wrap(() => loadSeasons(locale)))
  ipcMain.handle('api:history', (_e, { locale }: { locale?: string }) => wrap(() => loadHistory(locale)))
  ipcMain.handle('api:stream', (_e, { id }: { id: string }) => wrap(() => resolveStream(id)))
  ipcMain.handle('api:streamRelease', (_e, { contentId, videoToken }: { contentId: string; videoToken: string }) => wrap(() => releaseStream(contentId, videoToken)))
  ipcMain.handle('api:playhead', (_e, { contentId, playhead }: { contentId: string; playhead: number }) => wrap(() => setPlayhead(contentId, playhead)))
  ipcMain.handle('api:skipMarkers', (_e, { id }: { id: string }) => wrap(() => skipMarkers(id)))
  ipcMain.handle('api:thumbnails', (_e, { id }: { id: string }) => wrap(() => loadThumbnails(String(id ?? ''))))
  ipcMain.handle('api:nextEpisode', (_e, { id, locale }: { id: string; locale?: string }) => wrap(() => nextEpisode(id, locale)))
  ipcMain.handle('device:code', () => wrap(() => requestDeviceCode()))
  ipcMain.handle('device:poll', (_e, { device_code }: { device_code: string }) => wrap(() => pollDeviceToken(device_code)))
  ipcMain.handle('app:openExternal', (_e, { url }: { url: string }) =>
    wrap(async () => {
      if (typeof url !== 'string' || !/^https:\/\//i.test(url)) throw new Error('Invalid URL')
      await shell.openExternal(url)
    })
  )
  ipcMain.handle('api:lists', (_e, { contentId, locale }: { contentId?: string; locale?: string }) =>
    wrap(() => loadCustomLists(contentId, locale))
  )
  ipcMain.handle('api:listAdd', (_e, { listId, contentId }: { listId: string; contentId: string }) =>
    wrap(() => addToCustomList(listId, contentId))
  )
  ipcMain.handle('api:listRemove', (_e, { listId, contentId }: { listId: string; contentId: string }) =>
    wrap(() => removeFromCustomList(listId, contentId))
  )
  ipcMain.handle('api:listCreate', (_e, { title, initialContentId }: { title: string; initialContentId?: string }) =>
    wrap(() => createCustomList(title, initialContentId))
  )
  ipcMain.handle('api:listItems', (_e, { listId, locale }: { listId: string; locale?: string }) =>
    wrap(() => loadCustomListItems(listId, locale))
  )
  ipcMain.handle('api:listDelete', (_e, { listId }: { listId: string }) => wrap(() => deleteCustomList(listId)))
  ipcMain.handle('api:listRename', (_e, { listId, title }: { listId: string; title: string }) =>
    wrap(() => renameCustomList(listId, title))
  )
  ipcMain.handle('trackers:status', () => wrap(() => getTrackerStatus()))
  ipcMain.handle('trackers:setScope', (_e, { scope }: { scope: TrackerScope }) => wrap(() => setTrackerScope(scope)))
  ipcMain.handle('trackers:pairAniList', (_e, { clientId, viaPhone }: { clientId?: string; viaPhone?: boolean }) =>
    wrap(() => pairAniList(clientId, viaPhone))
  )
  ipcMain.handle('trackers:connectAniList', (_e, { token }: { token: string }) => wrap(() => connectAniListToken(token)))
  ipcMain.handle('trackers:disconnectAniList', () => wrap(() => disconnectAniList()))
  ipcMain.handle('trackers:pairMal', (_e, { clientId, viaPhone }: { clientId?: string; viaPhone?: boolean }) =>
    wrap(() => pairMal(clientId, viaPhone))
  )
  ipcMain.handle('trackers:phoneLinkUrl', () => phoneLinkUrl())
  ipcMain.handle('trackers:cancelPhone', () => cancelPhonePairing())
  ipcMain.handle('trackers:connectMal', (_e, { token }: { token: string }) => wrap(() => connectMalToken(token)))
  ipcMain.handle('trackers:disconnectMal', () => wrap(() => disconnectMal()))
  ipcMain.handle(
    'trailer:season',
    (
      _e,
      {
        seriesTitle,
        seasonTitle,
        seasonNumber,
        seriesId
      }: { seriesTitle: string; seasonTitle: string; seasonNumber: number; seriesId?: string }
    ) => wrap(() => resolveSeasonTrailer(String(seriesTitle), String(seasonTitle), Number(seasonNumber) || 1, seriesId ? String(seriesId) : undefined))
  )
  ipcMain.handle('trackers:resolveSeries', (_e, { seriesId, title }: { seriesId: string; title: string }) =>
    wrap(() => resolveSeriesTracker(seriesId, title))
  )
  ipcMain.handle(
    'trackers:toggleSeries',
    (_e, { provider, seriesId, title }: { provider: 'anilist' | 'mal'; seriesId: string; title: string }) =>
      wrap(() => toggleTrackSeries(provider, seriesId, title))
  )
  ipcMain.handle(
    'trackers:syncEpisode',
    (
      _e,
      payload: {
        seriesId: string
        episodeNumber: number | null
        meta?: Omit<EpisodeSyncContext, 'seriesId' | 'episodeNumber'>
      }
    ) =>
      wrap(() =>
        syncTrackerEpisode({
          ...(payload.meta ?? {}),
          seriesId: payload.seriesId,
          episodeNumber: payload.episodeNumber
        })
      )
  )
}
