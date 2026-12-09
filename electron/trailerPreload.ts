import { webFrame } from 'electron'

// Runs at document_start in the trailer WebContentsView before YouTube's embed scripts execute.
// Strips in-stream ad descriptors (adPlacements, playerAds, adSlots) from player JSON payloads
// without blocking BotGuard or SABR endpoints, keeping monetized trailers ad-free and seekable.
const STRIP_ADS_MAIN_WORLD = `(() => {
  if (window.__cdAdStrip) return
  window.__cdAdStrip = true
  const strip = (obj, depth = 0) => {
    if (!obj || typeof obj !== 'object' || depth > 4) return obj
    if ('adPlacements' in obj) obj.adPlacements = []
    if ('playerAds' in obj) obj.playerAds = []
    if ('adSlots' in obj) obj.adSlots = []
    if ('adBreakHeartbeatParams' in obj) delete obj.adBreakHeartbeatParams
    if ('adBreakParams' in obj) delete obj.adBreakParams
    if (obj.playerResponse && typeof obj.playerResponse === 'object') strip(obj.playerResponse, depth + 1)
    if (obj.PLAYER_VARS && typeof obj.PLAYER_VARS === 'object') strip(obj.PLAYER_VARS, depth + 1)
    if (obj.args && typeof obj.args === 'object') strip(obj.args, depth + 1)
    if (typeof obj.embedded_player_response === 'string' && /adPlacements|playerAds|adSlots/.test(obj.embedded_player_response)) {
      try { obj.embedded_player_response = JSON.stringify(strip(origParse(obj.embedded_player_response), depth + 1)) } catch {}
    }
    return obj
  }
  const origParse = JSON.parse
  JSON.parse = function (...args) {
    return strip(origParse.apply(this, args))
  }
  const origJson = Response.prototype.json
  Response.prototype.json = function (...args) {
    return origJson.apply(this, args).then(strip)
  }
  let initialResp
  try {
    Object.defineProperty(window, 'ytInitialPlayerResponse', {
      configurable: true,
      get: () => initialResp,
      set: (v) => { initialResp = strip(v) }
    })
  } catch {}
})()`

void webFrame.executeJavaScript(STRIP_ADS_MAIN_WORLD).catch(() => {})
