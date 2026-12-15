import { beforeEach, describe, expect, it, vi } from 'vitest'

const { crFetchMock } = vi.hoisted(() => ({
  crFetchMock: vi.fn()
}))

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/crunchy-deck-pin-test' },
  safeStorage: { isEncryptionAvailable: () => false }
}))

vi.mock('node:fs', () => {
  const fns = {
    writeFileSync: vi.fn(),
    readFileSync: vi.fn(),
    existsSync: vi.fn(() => false),
    rmSync: vi.fn()
  }
  return { ...fns, default: fns }
})

vi.mock('./syncQueue.js', () => ({ flushSyncQueue: vi.fn() }))
vi.mock('./series.js', () => ({ invalidateSeriesCaches: vi.fn() }))
vi.mock('./offlineVault.js', () => ({
  sealSecretString: (s: string) => Buffer.from(s, 'utf8'),
  unsealSecretString: () => null
}))

vi.mock('./client.js', () => {
  class CrError extends Error {
    status: number
    constructor(status: number, message: string) {
      super(message)
      this.status = status
    }
  }
  return {
    CR: { API: 'https://beta-api.crunchyroll.com' },
    CrError,
    crFetch: crFetchMock
  }
})

import {
  adoptToken,
  getProfiles,
  obtainPassToken,
  removeProfilePin,
  setProfilePin,
  switchProfile,
  updateProfile
} from './auth.js'
import { CrError } from './client.js'

describe('Profile PIN auth endpoints', () => {
  beforeEach(() => {
    crFetchMock.mockReset()
    adoptToken({
      access_token: 'tok-access',
      refresh_token: 'tok-refresh',
      account_id: 'acc-123',
      expires_in: 3600
    })
  })

  it('requests a CrPassToken for a 4-digit profile PIN and reads res.code', async () => {
    crFetchMock.mockResolvedValueOnce({ code: 'pt-pin-xyz' })
    const code = await obtainPassToken({ credentialType: 'profile_pin', value: '2468', profileId: 'prof-9' })
    expect(code).toBe('pt-pin-xyz')
    expect(crFetchMock).toHaveBeenCalledWith('https://beta-api.crunchyroll.com/auth/v1/acc-123/passtoken', {
      bearer: 'tok-access',
      json: { credential_type: 'profile_pin', value: '2468', profile_id: 'prof-9' }
    })
  })

  it('requests a CrPassToken for account password without profile_id', async () => {
    crFetchMock.mockResolvedValueOnce({ code: 'pt-pwd-abc' })
    const code = await obtainPassToken({ credentialType: 'password', value: 'hunter2' })
    expect(code).toBe('pt-pwd-abc')
    expect(crFetchMock).toHaveBeenCalledWith('https://beta-api.crunchyroll.com/auth/v1/acc-123/passtoken', {
      bearer: 'tok-access',
      json: { credential_type: 'password', value: 'hunter2' }
    })
  })

  it('maps 401/403/429 passtoken rejections to clear user errors without leaking authExpired status', async () => {
    crFetchMock.mockRejectedValueOnce(new CrError(403, 'forbidden'))
    await expect(
      obtainPassToken({ credentialType: 'profile_pin', value: '0000', profileId: 'prof-9' })
    ).rejects.toThrow('Incorrect PIN.')

    crFetchMock.mockRejectedValueOnce(new CrError(401, 'unauthorized'))
    await expect(obtainPassToken({ credentialType: 'password', value: 'wrong' })).rejects.toThrow(
      'Incorrect account password.'
    )

    crFetchMock.mockRejectedValueOnce(new CrError(429, 'rate_limited'))
    await expect(
      obtainPassToken({ credentialType: 'profile_pin', value: '0000', profileId: 'prof-9' })
    ).rejects.toThrow('Too many attempts. Wait a moment and try again.')
  })

  it('sends CrPassToken header when switching into a PIN-protected profile', async () => {
    crFetchMock.mockResolvedValueOnce({
      access_token: 'tok-access-2',
      refresh_token: 'tok-refresh-2',
      account_id: 'acc-123',
      expires_in: 3600
    })
    await switchProfile('prof-9', 'pt-pin-xyz')
    expect(crFetchMock).toHaveBeenCalledWith('https://beta-api.crunchyroll.com/auth/v1/token', {
      clientAuth: true,
      headers: { CrPassToken: 'pt-pin-xyz' },
      form: {
        refresh_token: 'tok-refresh',
        grant_type: 'refresh_token_profile_id',
        profile_id: 'prof-9',
        scope: 'offline_access'
      }
    })
  })

  it('sets and removes a Profile PIN with PUT/DELETE /accounts/v1/{accountId}/pin/{profileId}', async () => {
    await expect(setProfilePin('prof-9', '12', 'pt-pwd')).rejects.toThrow('PIN must be 4 digits.')

    crFetchMock.mockResolvedValueOnce(null)
    await expect(setProfilePin('prof-9', '1357', 'pt-pwd')).resolves.toBe(true)
    expect(crFetchMock).toHaveBeenCalledWith('https://beta-api.crunchyroll.com/accounts/v1/acc-123/pin/prof-9', {
      bearer: 'tok-access',
      method: 'PUT',
      headers: { CrPassToken: 'pt-pwd' },
      json: { pin: '1357' }
    })

    crFetchMock.mockResolvedValueOnce(null)
    await expect(removeProfilePin('prof-9', 'pt-pwd')).resolves.toBe(true)
    expect(crFetchMock).toHaveBeenCalledWith('https://beta-api.crunchyroll.com/accounts/v1/acc-123/pin/prof-9', {
      bearer: 'tok-access',
      method: 'DELETE',
      headers: { CrPassToken: 'pt-pwd' }
    })
  })

  it('uses v1 multiprofile PATCH without passToken and v2 validated PATCH with CrPassToken', async () => {
    crFetchMock.mockResolvedValueOnce({ profile_id: 'prof-9' })
    await updateProfile('prof-9', { profile_name: 'Alice' })
    expect(crFetchMock).toHaveBeenLastCalledWith('https://beta-api.crunchyroll.com/accounts/v1/me/multiprofile/prof-9', {
      bearer: 'tok-access',
      method: 'PATCH',
      headers: undefined,
      json: { profile_name: 'Alice' }
    })

    crFetchMock.mockResolvedValueOnce({ profile_id: 'prof-9' })
    crFetchMock.mockResolvedValueOnce({
      access_token: 'tok-access-3',
      refresh_token: 'tok-refresh-3',
      account_id: 'acc-123',
      expires_in: 3600
    })
    await updateProfile('prof-9', { profile_name: 'Alice', extended_maturity_rating: { UN: '14' } }, 'pt-pin-xyz')
    expect(crFetchMock).toHaveBeenCalledWith(
      'https://beta-api.crunchyroll.com/accounts/v2/acc-123/multiprofile/prof-9',
      {
        bearer: 'tok-access',
        method: 'PATCH',
        headers: { CrPassToken: 'pt-pin-xyz' },
        json: { profile_name: 'Alice', extended_maturity_rating: { UN: '14' } }
      }
    )
    expect(crFetchMock).toHaveBeenLastCalledWith('https://beta-api.crunchyroll.com/auth/v1/token', {
      clientAuth: true,
      form: { refresh_token: 'tok-refresh', grant_type: 'refresh_token', scope: 'offline_access' }
    })
  })

  it('omits maturity_rating when extended_maturity_rating is provided (mutually exclusive in CR v2)', async () => {
    crFetchMock.mockResolvedValueOnce({ profile_id: 'prof-9' })
    crFetchMock.mockResolvedValueOnce({
      access_token: 'tok-access-4',
      refresh_token: 'tok-refresh-4',
      account_id: 'acc-123',
      expires_in: 3600
    })
    await updateProfile(
      'prof-9',
      { extended_maturity_rating: { UN: '16' }, maturity_rating: 'M2' },
      'pt-pwd-123'
    )
    expect(crFetchMock).toHaveBeenCalledWith(
      'https://beta-api.crunchyroll.com/accounts/v2/acc-123/multiprofile/prof-9',
      {
        bearer: 'tok-access',
        method: 'PATCH',
        headers: { CrPassToken: 'pt-pwd-123' },
        json: { extended_maturity_rating: { UN: '16' } }
      }
    )
  })
})

describe('getProfiles', () => {
  it("marks this device's token profile selected, not CR's account-wide pick", async () => {
    crFetchMock.mockReset()
    const payload = Buffer.from(JSON.stringify({ profile_id: 'prof-kid' })).toString('base64url')
    adoptToken({ access_token: `h.${payload}.s`, refresh_token: 'r', account_id: 'acc-123', expires_in: 3600 })
    crFetchMock.mockResolvedValueOnce({
      profiles: [
        { profile_id: 'prof-main', is_primary: true, is_selected: true },
        { profile_id: 'prof-kid', is_selected: false }
      ]
    })
    const { profiles } = await getProfiles()
    expect(profiles.find((p) => p.is_selected)?.profile_id).toBe('prof-kid')
    expect(profiles.filter((p) => p.is_selected)).toHaveLength(1)
  })
})
