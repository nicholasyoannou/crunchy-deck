// Account + current-profile preferences. The bearer token is already profile-scoped (switchProfile
// re-mints it per profile), so GET/PATCH /accounts/v1/me/profile read+write the CURRENTLY selected
// profile — exactly the per-profile prefs the official apps sync.
import { crFetch, CR } from './client.js'
import { accessToken, accountCountry, accountId, getProfiles, profileGeneration, type ExtendedMaturityRating } from './auth.js'

/** Pure: whether a /subs/v4/accounts/{id}/subscriptions payload has its current subscription on hold (failed renewal). */
export function isSubscriptionOnHold(v4: any): boolean | null {
  if (!Array.isArray(v4?.subscriptions)) return null
  return v4.subscriptions.some((s: any) => s?.current !== false && (s?.status === 'hold' || s?.plan?.onHold === true))
}

// Only v4 reports a hold: v3 still says is_active while a failed renewal is pending. null = couldn't tell.
export async function subscriptionOnHold(): Promise<boolean | null> {
  const token = await accessToken()
  const v4 = await crFetch<any>(`${CR.API}/subs/v4/accounts/${encodeURIComponent(accountId())}/subscriptions`, {
    bearer: token
  }).catch(() => null)
  return isSubscriptionOnHold(v4)
}

function decodeJwt(token: string): Record<string, unknown> | null {
  try {
    return JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8'))
  } catch {
    return null
  }
}

export interface Membership {
  premium: boolean | null // null = couldn't determine from the token or subs API
  benefits: string[]
  planName: string | null // e.g. 'Mega Fan', 'Ultimate Fan', 'Fan', 'Crunchyroll Premium', 'Free'
  planType: string | null // e.g. 'Monthly', 'Annual', 'Quarterly', 'Free Trial'
  status: string | null // e.g. 'Active', 'Free Trial', 'Cancelled'
  biller: string | null // e.g. 'Crunchyroll', 'Apple', 'Google Play'
  nextRenewalDate: string | null // ISO timestamp
  concurrentStreams: number | null // e.g. 1, 4, 6
  perks: string[]
  email: string | null
  emailVerified: boolean | null
  username: string | null
  profileName: string | null
  avatar: string | null
  createdAt: string | null // ISO timestamp
  subscriptionCountry: string | null
}

function formatPlanTier(raw: string): string | null {
  const s = raw.trim()
  if (!s) return null
  if (/ultimate[_\s.-]*fan|super[_\s.-]*fan/i.test(s)) return 'Ultimate Fan'
  if (/mega[_\s.-]*fan/i.test(s)) return 'Mega Fan'
  if (/(?:^|[\s._-])fan(?:[\s._-]*(?:pack|monthly|annual|yearly|quarterly|tier|plan)|$)/i.test(s)) return 'Fan'
  return null
}

function formatPlanType(raw: string, isTrial: boolean): string | null {
  let cycle: string | null = null
  if (/annual|yearly|\byear\b|12[_\s.-]*m(?:onth)?/i.test(raw)) cycle = 'Annual'
  else if (/quarter|3[_\s.-]*m(?:onth)?/i.test(raw)) cycle = 'Quarterly'
  else if (/month|1[_\s.-]*m(?:onth)?/i.test(raw)) cycle = 'Monthly'
  if (isTrial) return cycle ? `${cycle} (Free Trial)` : 'Free Trial'
  return cycle
}

function formatBiller(raw: string): string | null {
  const s = raw.trim()
  if (!s) return null
  if (/apple|itunes|ios/i.test(s)) return 'Apple'
  if (/google|gplay|android/i.test(s)) return 'Google Play'
  if (/amazon/i.test(s)) return 'Amazon'
  if (/roku/i.test(s)) return 'Roku'
  if (/paypal/i.test(s)) return 'PayPal'
  if (/sony|playstation|psn/i.test(s)) return 'PlayStation'
  if (/crunchyroll|stripe|recurly|adyen|braintree|web|^cr$/i.test(s)) return 'Crunchyroll'
  return s.replace(/[_-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())
}

function parsePerks(benefits: string[]): string[] {
  const perks: string[] = []
  const add = (label: string) => {
    if (!perks.includes(label)) perks.push(label)
  }
  for (const b of benefits) {
    if (/^(?:no_ads|ad_free)$/i.test(b)) add('Ad-free')
    else if (/^simulcast/i.test(b)) add('Simulcasts')
    else if (/^offline_viewing$/i.test(b)) add('Offline viewing')
    else if (/game_vault/i.test(b)) add('Game Vault')
    else if (/^manga/i.test(b)) add('Manga')
    else if (/store_discount|merch/i.test(b)) add('Store discount')
  }
  return perks
}

/** Pure parser combining JWT claims, /accounts/v1/me, /accounts/v1/me/profile, selected multiprofile, and /subs/ payloads. */
export function buildMembershipInfo(input: {
  jwtBenefits?: string[]
  me?: any
  profile?: any
  selectedProfile?: any
  subsV3?: any
  subsV1?: any
}): Membership {
  const v1Item = Array.isArray(input.subsV1?.items) ? input.subsV1.items[0] : null
  const v3Sub =
    (Array.isArray(input.subsV3?.data) ? input.subsV3.data[0] : null) ??
    (Array.isArray(input.subsV3?.items) ? input.subsV3.items[0] : null) ??
    (input.subsV3 && typeof input.subsV3 === 'object' && !Array.isArray(input.subsV3) ? input.subsV3 : null)
  const v3Product =
    (Array.isArray(v3Sub?.subscription_products) ? v3Sub.subscription_products[0] : null) ??
    v3Sub?.product ??
    v3Sub?.plan ??
    null

  const extraBenefits: string[] = [
    ...(Array.isArray(v1Item?.benefits) ? v1Item.benefits : []),
    ...(Array.isArray(v3Sub?.benefits) ? v3Sub.benefits : [])
  ].filter((x): x is string => typeof x === 'string')

  const benefits = [...new Set([...(input.jwtBenefits ?? []), ...extraBenefits])]

  let concurrentStreams: number | null = null
  for (const b of benefits) {
    const m = /^concurrent_streams[._](\d+)$/i.exec(b)
    if (m) {
      const n = parseInt(m[1], 10)
      if (Number.isFinite(n) && n > 0) concurrentStreams = Math.max(concurrentStreams ?? 0, n)
    }
  }

  const skuCandidates = [
    v3Sub?.tier?.text,
    v3Sub?.tier?.value,
    v3Sub?.plan?.tier?.text,
    v3Sub?.plan?.tier?.value,
    v3Sub?.plan?.name,
    v3Sub?.plan_name,
    v3Sub?.sku,
    v3Product?.sku,
    v3Product?.tier,
    v3Product?.name,
    v1Item?.plan_key,
    v1Item?.sku,
    v1Item?.source,
    ...benefits
  ].filter((s): s is string => typeof s === 'string' && s.trim().length > 0)

  let planName: string | null = null
  for (const c of skuCandidates) {
    const tier = formatPlanTier(c)
    if (tier) {
      planName = tier
      break
    }
  }

  const hasSub =
    !!v1Item ||
    !!(v3Sub && (v3Sub.activeFreeTrial || v3Sub.nextRenewalDate || v3Product || v3Sub.sku || v3Sub.tier))
  const premium =
    benefits.length > 0
      ? benefits.some((b) => /premium|fan_pack|mega_fan|super_fan|ultimate_fan/i.test(b))
      : hasSub
        ? true
        : input.me
          ? false
          : null

  if (!planName) {
    if (premium === true) {
      if ((concurrentStreams ?? 0) >= 6) planName = 'Ultimate Fan'
      else if ((concurrentStreams ?? 0) >= 4 || benefits.includes('offline_viewing')) planName = 'Mega Fan'
      else if (concurrentStreams === 1) planName = 'Fan'
      else planName = 'Crunchyroll Premium'
    } else if (premium === false) {
      planName = 'Free'
    }
  }

  const isTrial = !!(v3Sub?.activeFreeTrial || v3Sub?.isFreeTrial || v1Item?.is_free_trial)
  const durationHint = [
    v3Sub?.plan?.duration,
    v3Sub?.plan?.period,
    v3Sub?.billingPeriod,
    v3Sub?.interval,
    v3Product?.duration,
    v3Product?.period,
    v3Product?.sku,
    v3Sub?.sku,
    v1Item?.sku
  ]
    .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
    .join(' ')
  const planType = formatPlanType(durationHint, isTrial)

  const rawStatus = typeof v3Sub?.status === 'string' ? v3Sub.status : null
  const status = isTrial
    ? 'Free Trial'
    : v3Sub?.nonRenewal || v3Sub?.cancelDate
      ? 'Cancels at period end'
      : rawStatus
        ? rawStatus.replace(/[_-]+/g, ' ').replace(/\b\w/g, (c: string) => c.toUpperCase())
        : premium === true
          ? 'Active'
          : premium === false
            ? 'Free'
            : null

  const rawBiller =
    (typeof v3Sub?.source === 'string' && v3Sub.source) ||
    (typeof v3Sub?.biller === 'string' && v3Sub.biller) ||
    (typeof v3Sub?.paymentProvider === 'string' && v3Sub.paymentProvider) ||
    (typeof v1Item?.biller === 'string' && v1Item.biller) ||
    (typeof v1Item?.source === 'string' && v1Item.source) ||
    ''
  const biller = formatBiller(rawBiller)

  const nextRenewalDate =
    (typeof v3Sub?.nextRenewalDate === 'string' && v3Sub.nextRenewalDate) ||
    (typeof v3Sub?.expirationDate === 'string' && v3Sub.expirationDate) ||
    (typeof v1Item?.valid_until === 'string' && v1Item.valid_until) ||
    null

  const email =
    (typeof input.me?.email === 'string' && input.me.email) ||
    (typeof input.profile?.email === 'string' && input.profile.email) ||
    null
  const emailVerified =
    typeof input.me?.email_verified === 'boolean'
      ? input.me.email_verified
      : typeof input.profile?.crleg_email_verified === 'boolean'
        ? input.profile.crleg_email_verified
        : null

  return {
    premium,
    benefits,
    planName,
    planType,
    status,
    biller,
    nextRenewalDate,
    concurrentStreams,
    perks: parsePerks(benefits),
    email,
    emailVerified,
    username:
      (typeof input.profile?.username === 'string' && input.profile.username) ||
      (typeof input.me?.username === 'string' && input.me.username) ||
      null,
    profileName:
      (typeof input.selectedProfile?.profile_name === 'string' && input.selectedProfile.profile_name) ||
      (typeof input.profile?.profile_name === 'string' && input.profile.profile_name) ||
      null,
    avatar:
      (typeof input.selectedProfile?.avatar === 'string' && input.selectedProfile.avatar) ||
      (typeof input.profile?.avatar === 'string' && input.profile.avatar) ||
      null,
    createdAt: (typeof input.me?.created === 'string' && input.me.created) || null,
    subscriptionCountry:
      (typeof v1Item?.subscription_country === 'string' && v1Item.subscription_country) ||
      (typeof v3Sub?.country === 'string' && v3Sub.country) ||
      (typeof input.subsV1?.subscription_country === 'string' && input.subsV1.subscription_country) ||
      null
  }
}

// Decodes JWT benefits and enriches with /accounts/v1/me, /accounts/v1/me/profile, and /subs/ plan details.
export async function getMembership(): Promise<Membership> {
  const token = await accessToken()
  const payload = decodeJwt(token)
  const jwtBenefits = Array.isArray(payload?.benefits) ? (payload!.benefits as string[]) : []
  console.log('[membership] benefits', JSON.stringify(jwtBenefits))

  const [me, profile, mp] = await Promise.all([
    crFetch<any>(`${CR.API}/accounts/v1/me`, { bearer: token }).catch(() => null),
    crFetch<any>(`${CR.API}/accounts/v1/me/profile`, { bearer: token }).catch(() => null),
    getProfiles().catch(() => null)
  ])
  const selectedProfile =
    mp?.profiles?.find((x) => x.is_selected) ??
    (typeof profile?.profile_id === 'string' ? mp?.profiles?.find((x) => x.profile_id === profile.profile_id) : undefined) ??
    mp?.profiles?.[0] ??
    null

  const externalId =
    (typeof me?.external_id === 'string' && me.external_id) ||
    (typeof payload?.external_id === 'string' && (payload.external_id as string)) ||
    null

  let subsV3: any = null
  let subsV1: any = null
  if (externalId) {
    ;[subsV3, subsV1] = await Promise.all([
      crFetch<any>(`${CR.API}/subs/v3/subscriptions/${encodeURIComponent(externalId)}`, { bearer: token }).catch(
        () => null
      ),
      crFetch<any>(`${CR.API}/subs/v1/subscriptions/${encodeURIComponent(externalId)}/benefits`, {
        bearer: token
      }).catch(() => null)
    ])
    if (subsV3) console.log('[membership] subsV3 keys', Object.keys(subsV3).join(','))
    if (subsV1) console.log('[membership] subsV1 keys', Object.keys(subsV1).join(','))
  }

  return buildMembershipInfo({ jwtBenefits, me, profile, selectedProfile, subsV3, subsV1 })
}

export interface ProfilePrefs {
  audioLanguage: string // locale code, e.g. 'ja-JP'
  subtitleLanguage: string // locale code, e.g. 'en-US'
  displayLanguage: string // UI / metadata locale, e.g. 'en-US'
  matureContent: boolean // CR maturity_rating: M3 = on, M2 = off
  closedCaptions: boolean
  audioDescription: boolean
  extendedMaturityRating?: ExtendedMaturityRating
  profileId?: string
  profileType?: string
  country?: string
}

// CR maturity flag: 'M3' allows mature content, 'M2' hides it.
const MATURE_ON = 'M3'
const MATURE_OFF = 'M2'

let cachedPrefs: { gen: number; data: ProfilePrefs } | null = null

export async function getEffectiveProfilePrefs(): Promise<ProfilePrefs | null> {
  const gen = profileGeneration()
  if (cachedPrefs && cachedPrefs.gen === gen) return cachedPrefs.data
  try {
    return await getProfilePrefs()
  } catch {
    return cachedPrefs?.data ?? null
  }
}

export async function getProfilePrefs(): Promise<ProfilePrefs> {
  const token = await accessToken()
  const gen = profileGeneration()
  const [p, mp] = await Promise.all([
    crFetch<any>(`${CR.API}/accounts/v1/me/profile`, { bearer: token }),
    getProfiles().catch(() => null)
  ])
  let profileId: string | undefined = typeof p?.profile_id === 'string' ? p.profile_id : undefined
  let profileType: string | undefined = typeof p?.profile_type === 'string' ? p.profile_type : undefined
  let maturityRaw: string | undefined = typeof p?.maturity_rating === 'string' ? p.maturity_rating : undefined
  let extendedMaturityRating: ExtendedMaturityRating | undefined =
    p?.extended_maturity_rating && typeof p.extended_maturity_rating === 'object' ? p.extended_maturity_rating : undefined

  // Prefer /accounts/v1/me/multiprofile's selected profile for maturity restrictions: /me/profile can lag
  // behind PATCH updates until a token refresh, whereas multiprofile reads directly from the profile record.
  const selected =
    mp?.profiles?.find((x) => x.is_selected) ??
    (profileId ? mp?.profiles?.find((x) => x.profile_id === profileId) : undefined) ??
    mp?.profiles?.[0]
  if (selected) {
    profileId ||= selected.profile_id
    profileType ||= selected.profile_type
    if (selected.extended_maturity_rating && typeof selected.extended_maturity_rating === 'object') {
      extendedMaturityRating = selected.extended_maturity_rating
    }
    if (typeof selected.maturity_rating === 'string' && selected.maturity_rating) {
      maturityRaw = selected.maturity_rating
    }
  }

  console.log('[prefs] fields', Object.keys(p ?? {}).join(','))
  console.log('[prefs] values', JSON.stringify({
    maturity: maturityRaw,
    extended: extendedMaturityRating,
    comm: p?.preferred_communication_language,
    audio: p?.preferred_content_audio_language,
    sub: p?.preferred_content_subtitle_language
  }))
  const data: ProfilePrefs = {
    audioLanguage: p?.preferred_content_audio_language ?? '',
    subtitleLanguage: p?.preferred_content_subtitle_language ?? '',
    displayLanguage: p?.preferred_communication_language ?? '',
    matureContent: maturityRaw === MATURE_ON,
    closedCaptions: !!p?.prefer_closed_captions,
    audioDescription: !!p?.prefer_description_audio_role,
    extendedMaturityRating,
    profileId,
    profileType,
    country: accountCountry()
  }
  cachedPrefs = { gen, data }
  return data
}

// Partial update — send only the fields the user changed. CR merges and syncs to every device.
export type ProfilePrefsPatch = Partial<ProfilePrefs>

export async function setProfilePrefs(patch: ProfilePrefsPatch): Promise<{ ok: true }> {
  const body: Record<string, unknown> = {}
  if (patch.audioLanguage !== undefined) body.preferred_content_audio_language = patch.audioLanguage
  if (patch.subtitleLanguage !== undefined) body.preferred_content_subtitle_language = patch.subtitleLanguage
  if (patch.displayLanguage !== undefined) body.preferred_communication_language = patch.displayLanguage
  if (patch.matureContent !== undefined) body.maturity_rating = patch.matureContent ? MATURE_ON : MATURE_OFF
  if (patch.closedCaptions !== undefined) body.prefer_closed_captions = patch.closedCaptions
  if (patch.audioDescription !== undefined) body.prefer_description_audio_role = patch.audioDescription
  const token = await accessToken()
  await crFetch(`${CR.API}/accounts/v1/me/profile`, { method: 'PATCH', json: body, bearer: token })
  cachedPrefs = null
  return { ok: true }
}
