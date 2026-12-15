import { describe, expect, it } from 'vitest'
import {
  buildWindowsWlanProfileXml,
  computeLanVerifyCode,
  computeRoomTag,
  deriveProximityCredentials,
  generateProximityPin,
  normalizeProximityPin,
  parseNetshWifiSecurity,
  parseNmcliWifiSecurity
} from './proximityWifi'

describe('proximityWifi credentials & auth', () => {
  it('generates 6-digit numeric PINs and normalizes formatted input', () => {
    for (let i = 0; i < 20; i++) {
      expect(generateProximityPin()).toMatch(/^\d{6}$/)
    }
    expect(normalizeProximityPin('482-917')).toBe('482917')
    expect(normalizeProximityPin(' 01 23 45 67 ')).toBe('012345')
  })

  it('derives deterministic opaque hidden SSIDs without app branding and strong WPA2 passphrases', () => {
    const a = deriveProximityCredentials('482917')
    const b = deriveProximityCredentials('482-917')
    const c = deriveProximityCredentials('482918')

    expect(a).toEqual(b)
    expect(a.hiddenSsid).toMatch(/^wl-[0-9a-f]{10}$/)
    expect(a.hiddenSsid.toLowerCase()).not.toContain('crunchy')
    expect(a.winDirectSsid).toMatch(/^DIRECT-[2-9A-Z]{2}-[0-9a-f]{8}$/)
    expect(a.winDirectSsid.toLowerCase()).not.toContain('crunchy')
    expect(a.passphrase.length).toBe(16)
    expect(a.authSecretHex).toMatch(/^[0-9a-f]{64}$/)

    expect(c.hiddenSsid).not.toBe(a.hiddenSsid)
    expect(c.passphrase).not.toBe(a.passphrase)
    expect(c.authSecretHex).not.toBe(a.authSecretHex)
  })

  it('builds a valid Windows hidden-network WPA2 WLAN profile XML', () => {
    const creds = deriveProximityCredentials('654321')
    const xml = buildWindowsWlanProfileXml(creds.hiddenSsid, creds.passphrase, true)
    expect(xml).toContain(`<name>${creds.hiddenSsid}</name>`)
    expect(xml).toContain('<nonBroadcast>true</nonBroadcast>')
    expect(xml).toContain('<connectionMode>manual</connectionMode>')
    expect(xml).toContain(`<keyMaterial>${creds.passphrase}</keyMaterial>`)
  })

  it('stretches salted room tags with scrypt (failing closed without salt) and produces deterministic 6-digit SAS codes', () => {
    const tagA = computeRoomTag('K7M-2P9', 'salt-1')
    const tagB = computeRoomTag('K7M2P9', 'salt-1')
    const tagC = computeRoomTag('K7M-2P9', 'salt-2')
    expect(tagA).toMatch(/^[0-9a-f]{8}$/)
    expect(tagA).toBe(tagB)
    expect(tagA).not.toBe(tagC)
    expect(computeRoomTag('K7M-2P9')).toBe('')
    expect(computeRoomTag('K7M-2P9', '')).toBe('')

    const sas1 = computeLanVerifyCode('nonce-123', 'guest-pub-key-A')
    const sas2 = computeLanVerifyCode('nonce-123', 'guest-pub-key-B')
    expect(sas1).toMatch(/^\d{3} \d{3}$/)
    expect(sas1).not.toBe(sas2)
  })

  it('detects open/public Wi-Fi vs password-protected home Wi-Fi on Linux and Windows', () => {
    expect(parseNmcliWifiSecurity('no:Neighbor:WPA2\nyes:CoffeeShop_Free:--\n')).toEqual({
      openWifi: true,
      ssid: 'CoffeeShop_Free',
      security: '--'
    })
    expect(parseNmcliWifiSecurity('yes:Home_5G:WPA2\n')).toEqual({
      openWifi: false,
      ssid: 'Home_5G',
      security: 'WPA2'
    })
    expect(parseNmcliWifiSecurity('yes:My\\:Home:WPA3\n')).toEqual({
      openWifi: false,
      ssid: 'My:Home',
      security: 'WPA3'
    })
    expect(
      parseNetshWifiSecurity(
        '    State                  : connected\n    SSID                   : Airport_WiFi\n    Authentication         : Open\n    Cipher                 : None\n'
      )
    ).toEqual({ openWifi: true, ssid: 'Airport_WiFi', security: 'Open' })
    expect(
      parseNetshWifiSecurity(
        '    State                  : connected\n    SSID                   : HomeNet\n    Authentication         : WPA2-Personal\n    Cipher                 : CCMP\n'
      )
    ).toEqual({ openWifi: false, ssid: 'HomeNet', security: 'WPA2-Personal' })
  })
})
