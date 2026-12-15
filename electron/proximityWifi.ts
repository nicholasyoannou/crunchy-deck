import { app, ipcMain } from 'electron'
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { wrap } from './ipc.js'

const execFileAsync = promisify(execFile)

const LINUX_HOST_CON = 'cd-prox-host'
const LINUX_GUEST_CON = 'cd-prox-guest'
const WIN_DIRECT_PREFIX_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ'
const PSK_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'

export interface ProximityCredentials {
  /** Clean 6-digit PIN string (e.g. "482917"). */
  pin: string
  /** Opaque hidden SSID used by Linux/SteamOS SoftAP hosts (never contains app branding). */
  hiddenSsid: string
  /** Opaque Wi-Fi Direct Legacy SSID used by Windows hosts (`DIRECT-XX-...` required by WinRT). */
  winDirectSsid: string
  /** 16-character WPA2-PSK passphrase derived from the 6-digit PIN. */
  passphrase: string
  /** 32-byte hex key used to authenticate the LAN WebSocket CPace PAKE handshake. */
  authSecretHex: string
}

export interface ProximityWifiStatus {
  active: boolean
  role: 'host' | 'guest' | null
  platform: NodeJS.Platform
  supportedHost: boolean
  supportedGuest: boolean
  hiddenSsid: boolean
  iface: string | null
  ips: string[]
}

export function generateProximityPin(): string {
  const n = crypto.randomInt(0, 1_000_000)
  return String(n).padStart(6, '0')
}

export function normalizeProximityPin(raw: string): string {
  return raw.replace(/\D/g, '').slice(0, 6)
}

const proximityCredsCache = new Map<string, ProximityCredentials>()

function hmacBuf(domain: string, seed: Buffer): Buffer {
  return crypto.createHmac('sha256', domain).update(seed).digest()
}

/** Deterministically derives opaque SSIDs, WPA2 passphrase, and handshake secret from a 6-digit PIN
 *  using memory-hard scrypt key stretching so sniffing the SSID cannot crack the PIN offline quickly. */
export function deriveProximityCredentials(rawPin: string): ProximityCredentials {
  const pin = normalizeProximityPin(rawPin)
  if (pin.length !== 6) {
    throw new Error('Proximity PIN must be 6 digits')
  }
  const cached = proximityCredsCache.get(pin)
  if (cached) return { ...cached }

  // Memory-hard KDF (~32 MB, N=32768, r=8, p=1): ~50-80ms once on host/guest, hours to brute-force 10^6 PINs.
  const seed = crypto.scryptSync(pin, 'cd-wt-proximity-pin-kdf-v2', 32, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 })
  const ssidDigest = hmacBuf('cd-wt-proximity-hidden-ssid-v2', seed)
  const hiddenSsid = `wl-${ssidDigest.subarray(0, 5).toString('hex')}`

  const winDigest = hmacBuf('cd-wt-proximity-win-ssid-v2', seed)
  const p0 = WIN_DIRECT_PREFIX_ALPHABET[winDigest[0] % WIN_DIRECT_PREFIX_ALPHABET.length]
  const p1 = WIN_DIRECT_PREFIX_ALPHABET[winDigest[1] % WIN_DIRECT_PREFIX_ALPHABET.length]
  const winDirectSsid = `DIRECT-${p0}${p1}-${winDigest.subarray(2, 6).toString('hex')}`

  const pskDigest = hmacBuf('cd-wt-proximity-wpa2-psk-v2', seed)
  let passphrase = ''
  for (let i = 0; i < 16; i++) {
    passphrase += PSK_ALPHABET[pskDigest[i] % PSK_ALPHABET.length]
  }

  const authSecret = hmacBuf('cd-wt-proximity-ws-auth-v2', seed)
  seed.fill(0)

  const out: ProximityCredentials = {
    pin,
    hiddenSsid,
    winDirectSsid,
    passphrase,
    authSecretHex: authSecret.toString('hex')
  }
  if (proximityCredsCache.size >= 8) proximityCredsCache.clear()
  proximityCredsCache.set(pin, out)
  return { ...out }
}

/** Canonicalizes a 6-character alphanumeric room code (matching `normalizeRoomCode` without the dash). */
export function normalizeRoomCodeSecret(raw: string): string {
  return raw
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1')
    .slice(0, 6)
}

/** Opaque 8-hex-char tag broadcast in LAN UDP beacons so plaintext room codes never cross UDP 47832.
 *  Requires a per-room `beaconSalt` and scrypt key-stretching so offline brute-force of a captured
 *  beacon is computationally infeasible. */
export function computeRoomTag(roomCode: string, beaconSalt?: string | null): string {
  const clean = normalizeRoomCodeSecret(roomCode)
  const salt = (beaconSalt ?? '').trim()
  if (!clean || !salt) return ''
  return crypto
    .scryptSync(clean, `cd-wt-room-tag-v2|${salt}`, 8, { N: 16384, r: 8, p: 1 })
    .toString('hex')
    .slice(0, 8)
}

/** SHA-256 commitment to the guest's ephemeral P-256 ECDH public key, sent BEFORE the host
 *  generates or reveals its challenge `nonce` so an active MITM cannot grind `ecdhPub` to forge SAS. */
export function computeEcdhCommitment(ecdhPub: string): string {
  if (!ecdhPub) return ''
  return crypto.createHash('sha256').update(`cd-wt-ecdh-commit-v1|${ecdhPub}`, 'utf8').digest('hex')
}

/** 6-digit Short Authentication String (SAS, formatted `482 917`) bound to the per-connection
 *  challenge nonce and the guest's committed P-256 ECDH public key. With commit-before-nonce,
 *  an active MITM gets a single 1-in-1,000,000 shot with zero grinding possible. */
export function computeLanVerifyCode(nonce: string, guestEcdhPub: string): string {
  if (!nonce || !guestEcdhPub) return ''
  const digest = crypto.createHash('sha256').update(`cd-wt-sas-v2|${nonce}|${guestEcdhPub}`, 'utf8').digest()
  const raw = String(digest.readUInt32BE(0) % 1_000_000).padStart(6, '0')
  return `${raw.slice(0, 3)} ${raw.slice(3)}`
}

/** Derives a 32-byte hex secret from a room code for Code-Required Wi-Fi room authentication. */
export function computeRoomCodeSecretHex(roomCode: string): string {
  const clean = normalizeRoomCodeSecret(roomCode)
  if (clean.length !== 6) throw new Error('Room code must be 6 characters')
  return crypto.createHmac('sha256', 'cd-wt-room-code-secret-v1').update(clean, 'utf8').digest('hex')
}

/** Derives the mutual LAN handshake key binding `CR_VAULT_APP_SECRET` (`appSalt`) with any
 *  room-level secret (6-digit offline PIN or Code-Required room code). */
export function deriveLanHandshakeKey(appSalt: string | null | undefined, roomSecretHex?: string | null): Buffer {
  const salt = (appSalt ?? '').trim()
  const room = (roomSecretHex ?? '').trim().toLowerCase()
  return crypto.createHmac('sha256', 'cd-wt-lan-handshake-v1').update(`${salt}|${room}`, 'utf8').digest()
}

/** Builds a temporary Windows `netsh wlan` WPA2-AES profile XML (manual connect, optional hidden SSID). */
export function buildWindowsWlanProfileXml(ssid: string, passphrase: string, hidden: boolean): string {
  if (!/^[A-Za-z0-9_-]{3,32}$/.test(ssid)) throw new Error('Invalid SSID format')
  if (!/^[A-Za-z0-9]{8,63}$/.test(passphrase)) throw new Error('Invalid passphrase format')
  const ssidHex = Buffer.from(ssid, 'utf8').toString('hex').toUpperCase()
  return `<?xml version="1.0"?>
<WLANProfile xmlns="http://www.microsoft.com/networking/WLAN/profile/v1">
  <name>${ssid}</name>
  <SSIDConfig>
    <SSID>
      <hex>${ssidHex}</hex>
      <name>${ssid}</name>
    </SSID>
    <nonBroadcast>${hidden ? 'true' : 'false'}</nonBroadcast>
  </SSIDConfig>
  <connectionType>ESS</connectionType>
  <connectionMode>manual</connectionMode>
  <MSM>
    <security>
      <authEncryption>
        <authentication>WPA2PSK</authentication>
        <encryption>AES</encryption>
        <useOneX>false</useOneX>
      </authEncryption>
      <sharedKey>
        <keyType>passPhrase</keyType>
        <protected>false</protected>
        <keyMaterial>${passphrase}</keyMaterial>
      </sharedKey>
    </security>
  </MSM>
</WLANProfile>`
}

function listPrivateIpv4s(ifaceFilter?: string | null): string[] {
  const ips: string[] = []
  const ifaces = os.networkInterfaces()
  for (const [name, entries] of Object.entries(ifaces)) {
    if (ifaceFilter && name !== ifaceFilter) continue
    for (const info of entries ?? []) {
      if (info.family !== 'IPv4' || info.internal) continue
      ips.push(info.address)
    }
  }
  return ips
}

async function waitForPrivateIp(ifaceFilter: string | null, timeoutMs: number): Promise<string[]> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const ips = listPrivateIpv4s(ifaceFilter)
    if (ips.length > 0) return ips
    await new Promise((r) => setTimeout(r, 350))
  }
  return listPrivateIpv4s(ifaceFilter)
}

function cleanSystemEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  // Steam Gaming Mode injects 32-bit gameoverlayrenderer.so via LD_PRELOAD and AppImage/Steam
  // runtime paths via LD_LIBRARY_PATH, which pollutes stderr or breaks host binaries like nmcli.
  delete env.LD_PRELOAD
  delete env.LD_LIBRARY_PATH
  delete env.LD_AUDIT
  delete env.LD_ORIGIN_PATH
  delete env.STEAM_LD_PRELOAD
  return env
}

function cleanErrText(raw: string): string {
  return raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/^ERROR:\s*ld\.so:/i.test(l))
    .join(' ')
    .trim()
}

async function execQuiet(cmd: string, args: string[], timeoutMs = 15_000): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  try {
    const res = await execFileAsync(cmd, args, { timeout: timeoutMs, windowsHide: true, env: cleanSystemEnv() })
    return { ok: true, stdout: String(res.stdout ?? ''), stderr: cleanErrText(String(res.stderr ?? '')) }
  } catch (err: any) {
    return {
      ok: false,
      stdout: String(err?.stdout ?? ''),
      stderr: cleanErrText(String(err?.stderr ?? err?.message ?? ''))
    }
  }
}

// ---- Runtime state ----
let activeRole: 'host' | 'guest' | null = null
let activeIface: string | null = null
let activeHidden = false
let prevLinuxWifiUuid: string | null = null
let prevLinuxWifiRadioOff = false
let prevWinWifiProfile: string | null = null
let activeWinGuestProfile: string | null = null
let winHostProc: ChildProcess | null = null
let prevMacWifiSsid: string | null = null

export function getProximityWifiStatus(): ProximityWifiStatus {
  const platform = process.platform
  return {
    active: activeRole !== null,
    role: activeRole,
    platform,
    supportedHost: platform === 'linux' || platform === 'win32',
    supportedGuest: platform === 'linux' || platform === 'win32' || platform === 'darwin',
    hiddenSsid: activeHidden,
    iface: activeIface,
    ips: listPrivateIpv4s(activeIface)
  }
}

// ---- Linux / SteamOS (NetworkManager, zero sudo, zero dnsmasq) ----

async function findLinuxWifiDevice(): Promise<string | null> {
  const res = await execQuiet('nmcli', ['-t', '-f', 'DEVICE,TYPE', 'device', 'status'], 6000)
  if (!res.ok) return null
  for (const line of res.stdout.split(/\r?\n/)) {
    const [dev, type] = line.split(':')
    if (dev && type === 'wifi') return dev.trim()
  }
  return null
}

async function getActiveLinuxWifiUuid(dev: string): Promise<string | null> {
  const res = await execQuiet('nmcli', ['-t', '-f', 'UUID,TYPE,DEVICE,NAME', 'connection', 'show', '--active'], 6000)
  if (!res.ok) return null
  for (const line of res.stdout.split(/\r?\n/)) {
    const [uuid, type, device, name] = line.split(':')
    if (uuid && type === '802-11-wireless' && device === dev && name !== LINUX_HOST_CON && name !== LINUX_GUEST_CON) {
      return uuid.trim()
    }
  }
  return null
}

async function deleteLinuxTempProfiles(): Promise<void> {
  await execQuiet('nmcli', ['connection', 'delete', 'id', LINUX_HOST_CON], 6000)
  await execQuiet('nmcli', ['connection', 'delete', 'id', LINUX_GUEST_CON], 6000)
}

async function ensureLinuxWifiRadioOn(dev: string): Promise<void> {
  const radio = await execQuiet('nmcli', ['radio', 'wifi'], 4000)
  const isDisabled = radio.ok && /disabled/i.test(radio.stdout)
  if (isDisabled) {
    console.log('[prox] Wi-Fi radio is off — enabling temporarily for direct proximity link')
    const enable = await execQuiet('nmcli', ['radio', 'wifi', 'on'], 6000)
    if (enable.ok) {
      prevLinuxWifiRadioOff = true
    } else {
      throw new Error('Turn on Wi-Fi in Quick Settings (no internet or router needed) to use Nearby Offline.')
    }
  }
  // Wait briefly for wlan0 to transition out of `unavailable` after radio-on.
  const deadline = Date.now() + 4500
  while (Date.now() < deadline) {
    const st = await execQuiet('nmcli', ['-t', '-f', 'DEVICE,STATE', 'device', 'status'], 4000)
    const line = st.stdout.split(/\r?\n/).find((l) => l.startsWith(`${dev}:`))
    const state = line?.split(':')[1]?.trim().toLowerCase() ?? ''
    if (state && state !== 'unavailable' && state !== 'unmanaged') return
    await new Promise((r) => setTimeout(r, 300))
  }
  const finalRadio = await execQuiet('nmcli', ['radio', 'wifi'], 4000)
  if (finalRadio.ok && /disabled/i.test(finalRadio.stdout)) {
    throw new Error('Turn on Wi-Fi in Quick Settings (no internet or router needed) to use Nearby Offline.')
  }
}

async function startLinuxHostAp(creds: ProximityCredentials): Promise<ProximityWifiStatus> {
  const dev = await findLinuxWifiDevice()
  if (!dev) throw new Error('No Wi-Fi adapter found on this device.')
  prevLinuxWifiRadioOff = false
  await ensureLinuxWifiRadioOn(dev)
  prevLinuxWifiUuid = prevLinuxWifiRadioOff ? null : await getActiveLinuxWifiUuid(dev)
  await deleteLinuxTempProfiles()

  console.log(`[prox] starting hidden SoftAP on ${dev}`)
  // Hidden WPA2 SoftAP using wpa_supplicant AP mode + IPv4 link-local (no dnsmasq, no hostapd, no sudo).
  const addRes = await execQuiet(
    'nmcli',
    [
      'connection', 'add',
      'type', 'wifi',
      'ifname', dev,
      'con-name', LINUX_HOST_CON,
      'autoconnect', 'no',
      'ssid', creds.hiddenSsid,
      '802-11-wireless.mode', 'ap',
      '802-11-wireless.band', 'bg',
      '802-11-wireless.hidden', 'yes',
      'wifi-sec.key-mgmt', 'wpa-psk',
      'wifi-sec.psk', creds.passphrase,
      'ipv4.method', 'link-local',
      'ipv6.method', 'link-local'
    ],
    10_000
  )
  if (!addRes.ok) {
    console.log(`[prox] nmcli connection add failed: ${addRes.stderr}`)
    throw new Error(`Could not configure private Wi-Fi: ${addRes.stderr || 'nmcli failed'}`)
  }

  const upRes = await execQuiet('nmcli', ['connection', 'up', 'id', LINUX_HOST_CON], 15_000)
  if (!upRes.ok) {
    console.log(`[prox] nmcli connection up failed: ${upRes.stderr}`)
    await deleteLinuxTempProfiles()
    if (prevLinuxWifiUuid) void execQuiet('nmcli', ['connection', 'up', 'uuid', prevLinuxWifiUuid], 10_000)
    else if (prevLinuxWifiRadioOff) void execQuiet('nmcli', ['radio', 'wifi', 'off'], 6000)
    prevLinuxWifiUuid = null
    prevLinuxWifiRadioOff = false
    throw new Error(`Could not start private Wi-Fi: ${upRes.stderr || 'nmcli up failed'}`)
  }

  activeRole = 'host'
  activeIface = dev
  activeHidden = true
  const ips = await waitForPrivateIp(dev, 8000)
  console.log(`[prox] hidden SoftAP active on ${dev}, ips=${JSON.stringify(ips)}`)
  return { ...getProximityWifiStatus(), ips }
}

async function joinLinuxGuestWifi(creds: ProximityCredentials): Promise<ProximityWifiStatus> {
  const dev = await findLinuxWifiDevice()
  if (!dev) throw new Error('No Wi-Fi adapter found on this device.')
  prevLinuxWifiRadioOff = false
  await ensureLinuxWifiRadioOn(dev)
  prevLinuxWifiUuid = prevLinuxWifiRadioOff ? null : await getActiveLinuxWifiUuid(dev)
  await deleteLinuxTempProfiles()

  // Attempt 1: hidden opaque AP hosted by Steam Deck / Linux (link-local IPv4, ~1-2s).
  const tryConnect = async (ssid: string, hidden: boolean, ipv4Method: 'link-local' | 'auto'): Promise<boolean> => {
    await execQuiet('nmcli', ['connection', 'delete', 'id', LINUX_GUEST_CON], 5000)
    const add = await execQuiet(
      'nmcli',
      [
        'connection', 'add',
        'type', 'wifi',
        'ifname', dev,
        'con-name', LINUX_GUEST_CON,
        'autoconnect', 'no',
        'ssid', ssid,
        '802-11-wireless.mode', 'infrastructure',
        '802-11-wireless.hidden', hidden ? 'yes' : 'no',
        'wifi-sec.key-mgmt', 'wpa-psk',
        'wifi-sec.psk', creds.passphrase,
        'ipv4.method', ipv4Method,
        'ipv6.method', 'link-local'
      ],
      8000
    )
    if (!add.ok) return false
    const up = await execQuiet('nmcli', ['connection', 'up', 'id', LINUX_GUEST_CON], 14_000)
    return up.ok
  }

  let ok = await tryConnect(creds.hiddenSsid, true, 'link-local')
  let usedHidden = true
  if (!ok) {
    // Attempt 2: opaque Wi-Fi Direct Legacy SoftAP hosted by Windows (DHCP 192.168.137.x).
    await execQuiet('nmcli', ['device', 'wifi', 'rescan', 'ifname', dev], 6000)
    ok = await tryConnect(creds.winDirectSsid, false, 'auto')
    usedHidden = false
  }
  if (!ok) {
    await deleteLinuxTempProfiles()
    if (prevLinuxWifiUuid) void execQuiet('nmcli', ['connection', 'up', 'uuid', prevLinuxWifiUuid], 10_000)
    prevLinuxWifiUuid = null
    throw new Error('Could not find that nearby room. Double-check the 6-digit PIN and stay close to the host.')
  }

  activeRole = 'guest'
  activeIface = dev
  activeHidden = usedHidden
  const ips = await waitForPrivateIp(dev, 8000)
  return { ...getProximityWifiStatus(), ips }
}

// ---- Windows (WinRT WiFiDirectAdvertisementPublisher for Host; netsh wlan for Hidden Guest) ----

async function getActiveWindowsWifiProfile(): Promise<string | null> {
  const res = await execQuiet('netsh', ['wlan', 'show', 'interfaces'], 5000)
  if (!res.ok) return null
  const m = /^\s*Profile\s*:\s*(.+)$/im.exec(res.stdout)
  return m ? m[1].trim() : null
}

async function startWindowsHostAp(creds: ProximityCredentials): Promise<ProximityWifiStatus> {
  // WinRT WiFiDirectAdvertisementPublisher creates a standard WPA2 SoftAP with built-in DHCP
  // (192.168.137.1) and NO admin/UAC prompt. Keeping the process alive maintains the SoftAP;
  // killing it or closing stdin tears it down cleanly.
  const psScript = [
    '$ErrorActionPreference = "Stop"',
    '[Windows.Devices.WiFiDirect.WiFiDirectAdvertisementPublisher, Windows.Devices.WiFiDirect, ContentType=WindowsRuntime] | Out-Null',
    '[Windows.Security.Credentials.PasswordCredential, Windows.Security.Credentials, ContentType=WindowsRuntime] | Out-Null',
    '$pub = New-Object Windows.Devices.WiFiDirect.WiFiDirectAdvertisementPublisher',
    '$pub.Advertisement.IsAutonomousGroupOwnerEnabled = $true',
    '$pub.Advertisement.ListenStateDiscoverability = [Windows.Devices.WiFiDirect.WiFiDirectAdvertisementListenStateDiscoverability]::Normal',
    '$pub.Advertisement.LegacySettings.IsEnabled = $true',
    `$pub.Advertisement.LegacySettings.Ssid = "${creds.winDirectSsid}"`,
    `$cred = New-Object Windows.Security.Credentials.PasswordCredential`,
    `$cred.Password = "${creds.passphrase}"`,
    '$pub.Advertisement.LegacySettings.Passphrase = $cred',
    '$pub.Start()',
    '$deadline = (Get-Date).AddSeconds(10)',
    'while ($pub.Status -ne [Windows.Devices.WiFiDirect.WiFiDirectAdvertisementPublisherStatus]::Started -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 150 }',
    'if ($pub.Status -ne [Windows.Devices.WiFiDirect.WiFiDirectAdvertisementPublisherStatus]::Started) { throw "Publisher status: $($pub.Status)" }',
    '[Console]::Out.WriteLine("READY")',
    '[Console]::Out.Flush()',
    'try { while ($null -ne [Console]::In.ReadLine()) {} } finally { try { $pub.Stop() } catch {} }'
  ].join('\n')

  await stopProximityWifi()

  const proc = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psScript], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true
  })
  winHostProc = proc

  await new Promise<void>((resolve, reject) => {
    let stdout = ''
    let stderr = ''
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try {
        proc.kill()
      } catch {
        /* ignore */
      }
      reject(new Error('Timed out starting Windows direct Wi-Fi.'))
    }, 12_000)

    proc.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
      if (!settled && stdout.includes('READY')) {
        settled = true
        clearTimeout(timer)
        resolve()
      }
    })
    proc.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })
    proc.on('exit', (code) => {
      if (winHostProc === proc) winHostProc = null
      if (!settled) {
        settled = true
        clearTimeout(timer)
        reject(new Error(`Could not start Windows direct Wi-Fi: ${stderr.trim() || `exit ${code}`}`))
      }
    })
  })

  activeRole = 'host'
  activeIface = null
  activeHidden = false
  const ips = await waitForPrivateIp(null, 5000)
  return { ...getProximityWifiStatus(), ips }
}

async function joinWindowsGuestWifi(creds: ProximityCredentials): Promise<ProximityWifiStatus> {
  prevWinWifiProfile = await getActiveWindowsWifiProfile()

  const tryWinConnect = async (ssid: string, hidden: boolean): Promise<boolean> => {
    const tmpXml = path.join(os.tmpdir(), `cd-prox-${crypto.randomBytes(6).toString('hex')}.xml`)
    try {
      fs.writeFileSync(tmpXml, buildWindowsWlanProfileXml(ssid, creds.passphrase, hidden), { mode: 0o600 })
      const add = await execQuiet('netsh', ['wlan', 'add', 'profile', `filename=${tmpXml}`, 'user=current'], 8000)
      if (!add.ok) return false
    } finally {
      try {
        fs.unlinkSync(tmpXml)
      } catch {
        /* ignore */
      }
    }

    const conn = await execQuiet('netsh', ['wlan', 'connect', `name=${ssid}`, `ssid=${ssid}`], 8000)
    if (!conn.ok) {
      await execQuiet('netsh', ['wlan', 'delete', 'profile', `name=${ssid}`], 5000)
      return false
    }

    // Poll `netsh wlan show interfaces` up to 9s to verify L2 association to this SSID.
    const deadline = Date.now() + 9000
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 450))
      const st = await execQuiet('netsh', ['wlan', 'show', 'interfaces'], 4000)
      if (st.ok && new RegExp(`^\\s*SSID\\s*:\\s*${ssid}\\s*$`, 'im').test(st.stdout) && /^\s*State\s*:\s*connected\b/im.test(st.stdout)) {
        activeWinGuestProfile = ssid
        return true
      }
    }
    await execQuiet('netsh', ['wlan', 'disconnect'], 4000)
    await execQuiet('netsh', ['wlan', 'delete', 'profile', `name=${ssid}`], 5000)
    return false
  }

  let ok = await tryWinConnect(creds.hiddenSsid, true)
  let usedHidden = true
  if (!ok) {
    ok = await tryWinConnect(creds.winDirectSsid, false)
    usedHidden = false
  }
  if (!ok) {
    if (prevWinWifiProfile) {
      await execQuiet('netsh', ['wlan', 'connect', `name=${prevWinWifiProfile}`], 6000)
      prevWinWifiProfile = null
    }
    throw new Error('Could not find that nearby room. Double-check the 6-digit PIN and stay close to the host.')
  }

  activeRole = 'guest'
  activeIface = null
  activeHidden = usedHidden
  // On Linux/Deck hosts (link-local, no DHCP), Windows assigns APIPA 169.254.x.x after DHCP timeout.
  const ips = await waitForPrivateIp(null, 2000)
  return { ...getProximityWifiStatus(), ips }
}

// ---- macOS Guest ----

async function findMacWifiDevice(): Promise<string> {
  const res = await execQuiet('networksetup', ['-listallhardwareports'], 5000)
  const m = /Hardware Port:\s*(?:Wi-Fi|AirPort)\r?\nDevice:\s*(\S+)/i.exec(res.stdout)
  return m ? m[1] : 'en0'
}

async function joinMacGuestWifi(creds: ProximityCredentials): Promise<ProximityWifiStatus> {
  const dev = await findMacWifiDevice()
  const cur = await execQuiet('networksetup', ['-getairportnetwork', dev], 5000)
  const curMatch = /Current Wi-Fi Network:\s*(.+)$/m.exec(cur.stdout)
  prevMacWifiSsid = curMatch ? curMatch[1].trim() : null

  let ok = (await execQuiet('networksetup', ['-setairportnetwork', dev, creds.hiddenSsid, creds.passphrase], 12_000)).ok
  let usedHidden = true
  if (!ok) {
    ok = (await execQuiet('networksetup', ['-setairportnetwork', dev, creds.winDirectSsid, creds.passphrase], 12_000)).ok
    usedHidden = false
  }
  if (!ok) {
    throw new Error('Could not find that nearby room. Double-check the 6-digit PIN and stay close to the host.')
  }
  activeRole = 'guest'
  activeIface = dev
  activeHidden = usedHidden
  const ips = await waitForPrivateIp(dev, 8000)
  return { ...getProximityWifiStatus(), ips }
}

// ---- Public lifecycle API ----

export async function startProximityHostWifi(pin: string): Promise<ProximityWifiStatus> {
  const creds = deriveProximityCredentials(pin)
  await stopProximityWifi()
  if (process.platform === 'linux') return startLinuxHostAp(creds)
  if (process.platform === 'win32') return startWindowsHostAp(creds)
  throw new Error('Hosting an offline direct Wi-Fi room is supported on Steam Deck / Linux and Windows. On macOS, join a host or use a shared offline Wi-Fi.')
}

export async function joinProximityGuestWifi(pin: string): Promise<ProximityWifiStatus> {
  const creds = deriveProximityCredentials(pin)
  await stopProximityWifi()
  if (process.platform === 'linux') return joinLinuxGuestWifi(creds)
  if (process.platform === 'win32') return joinWindowsGuestWifi(creds)
  if (process.platform === 'darwin') return joinMacGuestWifi(creds)
  throw new Error(`Direct proximity Wi-Fi is not supported on ${process.platform}.`)
}

export async function stopProximityWifi(): Promise<void> {
  const wasActive = activeRole !== null || winHostProc !== null || activeWinGuestProfile !== null
  activeRole = null
  activeIface = null
  activeHidden = false

  if (process.platform === 'linux') {
    await deleteLinuxTempProfiles()
    if (prevLinuxWifiUuid) {
      const uuid = prevLinuxWifiUuid
      prevLinuxWifiUuid = null
      await execQuiet('nmcli', ['connection', 'up', 'uuid', uuid], 10_000)
    } else if (prevLinuxWifiRadioOff) {
      prevLinuxWifiRadioOff = false
      await execQuiet('nmcli', ['radio', 'wifi', 'off'], 6000)
    }
    return
  }

  if (process.platform === 'win32') {
    if (winHostProc) {
      const p = winHostProc
      winHostProc = null
      try {
        p.stdin?.end()
      } catch {
        /* ignore */
      }
      setTimeout(() => {
        try {
          if (!p.killed) p.kill()
        } catch {
          /* ignore */
        }
      }, 600)
    }
    if (activeWinGuestProfile) {
      const prof = activeWinGuestProfile
      activeWinGuestProfile = null
      await execQuiet('netsh', ['wlan', 'disconnect'], 4000)
      await execQuiet('netsh', ['wlan', 'delete', 'profile', `name=${prof}`], 5000)
    }
    if (wasActive && prevWinWifiProfile) {
      const prev = prevWinWifiProfile
      prevWinWifiProfile = null
      await execQuiet('netsh', ['wlan', 'connect', `name=${prev}`], 8000)
    }
    return
  }

  if (process.platform === 'darwin' && wasActive && prevMacWifiSsid) {
    const prev = prevMacWifiSsid
    prevMacWifiSsid = null
    const dev = await findMacWifiDevice()
    await execQuiet('networksetup', ['-setairportnetwork', dev, prev], 8000)
  }
}

/** Synchronous best-effort teardown for app exit so temporary AP/guest profiles never linger. */
function cleanupSyncOnQuit(): void {
  if (winHostProc) {
    try {
      winHostProc.stdin?.end()
      winHostProc.kill()
    } catch {
      /* ignore */
    }
    winHostProc = null
  }
  if (process.platform === 'linux' && (activeRole !== null || prevLinuxWifiUuid || prevLinuxWifiRadioOff)) {
    const cleanEnv = cleanSystemEnv()
    try {
      execFileSync('nmcli', ['connection', 'delete', 'id', LINUX_HOST_CON], { timeout: 3000, stdio: 'ignore', env: cleanEnv })
    } catch {
      /* ignore */
    }
    try {
      execFileSync('nmcli', ['connection', 'delete', 'id', LINUX_GUEST_CON], { timeout: 3000, stdio: 'ignore', env: cleanEnv })
    } catch {
      /* ignore */
    }
    if (prevLinuxWifiUuid) {
      try {
        execFileSync('nmcli', ['connection', 'up', 'uuid', prevLinuxWifiUuid], { timeout: 5000, stdio: 'ignore', env: cleanEnv })
      } catch {
        /* ignore */
      }
      prevLinuxWifiUuid = null
    } else if (prevLinuxWifiRadioOff) {
      try {
        execFileSync('nmcli', ['radio', 'wifi', 'off'], { timeout: 4000, stdio: 'ignore', env: cleanEnv })
      } catch {
        /* ignore */
      }
      prevLinuxWifiRadioOff = false
    }
  } else if (process.platform === 'win32' && activeWinGuestProfile) {
    try {
      execFileSync('netsh', ['wlan', 'disconnect'], { timeout: 3000, stdio: 'ignore', windowsHide: true })
      execFileSync('netsh', ['wlan', 'delete', 'profile', `name=${activeWinGuestProfile}`], { timeout: 3000, stdio: 'ignore', windowsHide: true })
    } catch {
      /* ignore */
    }
    activeWinGuestProfile = null
    if (prevWinWifiProfile) {
      try {
        execFileSync('netsh', ['wlan', 'connect', `name=${prevWinWifiProfile}`], { timeout: 4000, stdio: 'ignore', windowsHide: true })
      } catch {
        /* ignore */
      }
      prevWinWifiProfile = null
    }
  }
  activeRole = null
}

export interface WifiSecurityInfo {
  /** True when the active Wi-Fi network has no encryption/password (café, hotel, airport, open hotspot). */
  openWifi: boolean
  ssid: string | null
  security: string
}

/** Parses `nmcli -t -f ACTIVE,SSID,SECURITY dev wifi` output (Linux / SteamOS). */
export function parseNmcliWifiSecurity(stdout: string): WifiSecurityInfo {
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line.startsWith('yes:')) continue
    // Format: yes:<ssid>:<security> (nmcli escapes literal colons inside SSIDs as `\:`.)
    const rest = line.slice(4)
    const lastColon = rest.lastIndexOf(':')
    if (lastColon < 0) continue
    const ssid = rest.slice(0, lastColon).replace(/\\:/g, ':').trim() || null
    const security = rest.slice(lastColon + 1).trim()
    const isProtected = /(WPA|RSN|SAE|802\.1X|WEP|OWE)/i.test(security)
    const openWifi = !isProtected && (security === '' || security === '--' || /^none$/i.test(security) || /^open$/i.test(security))
    return { openWifi, ssid, security: security || 'Open' }
  }
  return { openWifi: false, ssid: null, security: 'unknown' }
}

/** Parses `netsh wlan show interfaces` output (Windows). */
export function parseNetshWifiSecurity(stdout: string): WifiSecurityInfo {
  const stateMatch = /^\s*State\s*:\s*(.+)$/im.exec(stdout)
  if (stateMatch && !/connected/i.test(stateMatch[1])) {
    return { openWifi: false, ssid: null, security: 'disconnected' }
  }
  const ssid = /^\s*SSID\s*:\s*(.+)$/im.exec(stdout)?.[1]?.trim() || null
  const auth = /^\s*Authentication\s*:\s*(.+)$/im.exec(stdout)?.[1]?.trim() || ''
  const cipher = /^\s*Cipher\s*:\s*(.+)$/im.exec(stdout)?.[1]?.trim() || ''
  if (!auth && !cipher) return { openWifi: false, ssid, security: 'unknown' }
  const openWifi = /^open$/i.test(auth) || /^none$/i.test(cipher)
  return { openWifi, ssid, security: auth || cipher }
}

/** Detects whether the active Wi-Fi connection is an open/passwordless network (e.g. café/hotel Wi-Fi)
 *  so Watch Together can automatically step up room security to Code + Ask to join. */
export async function detectCurrentWifiSecurity(): Promise<WifiSecurityInfo> {
  try {
    if (process.platform === 'linux') {
      const res = await execQuiet('nmcli', ['-t', '-f', 'ACTIVE,SSID,SECURITY', 'dev', 'wifi', 'list', '--rescan', 'no'], 1500)
      if (res.ok) return parseNmcliWifiSecurity(res.stdout)
      return { openWifi: false, ssid: null, security: 'unknown' }
    }
    if (process.platform === 'win32') {
      const res = await execQuiet('netsh', ['wlan', 'show', 'interfaces'], 2500)
      if (res.ok) return parseNetshWifiSecurity(res.stdout)
      return { openWifi: false, ssid: null, security: 'unknown' }
    }
  } catch {
    /* fallback to home/unknown default */
  }
  return { openWifi: false, ssid: null, security: 'unknown' }
}

export function initProximityWifi(): void {
  // Crash recovery: remove any leftover temporary NM connections from an unclean shutdown.
  if (process.platform === 'linux') {
    void deleteLinuxTempProfiles()
  }

  ipcMain.handle('wt:wifiSecurity', () => wrap(async () => detectCurrentWifiSecurity()))
  ipcMain.handle('wt:proxStatus', () => wrap(async () => getProximityWifiStatus()))

  ipcMain.handle('wt:proxHostStart', (_e, { pin }: { pin?: string }) =>
    wrap(async () => {
      const chosenPin = pin ? normalizeProximityPin(pin) : generateProximityPin()
      const creds = deriveProximityCredentials(chosenPin)
      const status = await startProximityHostWifi(chosenPin)
      return {
        pin: creds.pin,
        status
      }
    })
  )

  ipcMain.handle('wt:proxGuestJoin', (_e, { pin }: { pin: string }) =>
    wrap(async () => {
      const creds = deriveProximityCredentials(pin)
      const status = await joinProximityGuestWifi(creds.pin)
      return {
        pin: creds.pin,
        status
      }
    })
  )

  ipcMain.handle('wt:proxStop', () =>
    wrap(async () => {
      await stopProximityWifi()
      return getProximityWifiStatus()
    })
  )

  app.on('before-quit', cleanupSyncOnQuit)
}
