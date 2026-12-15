const { execFileSync } = require('node:child_process')
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { flipFuses, FuseVersion, FuseV1Options } = require('@electron/fuses')

// electron-builder afterPack hook:
// 1. Flip Electron Fuses on every target so packaged binaries cannot be run as a bare Node runtime
//    (`ELECTRON_RUN_AS_NODE=1`) or attached via `--inspect` / `--remote-debugging-port`.
// 2. Sign `resources/app.asar` with the release Ed25519 key (`CR_ASAR_SIGN_KEY`) into
//    `resources/app.asar.sig` so the native helper verifies host archive integrity at runtime.
// 3. Production VMP-sign Windows/macOS builds with castLabs EVS so Widevine L3/VMP works against
//    production license servers (Linux does not require VMP signing).
//
// Set EVS_SKIP=1 to skip VMP signing (fuses & asar signature are still applied).
function resolveExecutable(context) {
  const { appOutDir, electronPlatformName, packager } = context
  if (electronPlatformName === 'darwin') {
    return path.join(appOutDir, `${packager.appInfo.productFilename}.app`)
  }
  if (electronPlatformName === 'win32') {
    return path.join(appOutDir, `${packager.appInfo.productFilename}.exe`)
  }
  return path.join(appOutDir, packager.executableName)
}

function resolveResourcesDir(context) {
  const { appOutDir, electronPlatformName, packager } = context
  if (electronPlatformName === 'darwin') {
    return path.join(appOutDir, `${packager.appInfo.productFilename}.app`, 'Contents', 'Resources')
  }
  return path.join(appOutDir, 'resources')
}

function signAsarArchive(context) {
  const rawKey = (process.env.CR_ASAR_SIGN_KEY || '').trim()
  if (!rawKey) {
    if (process.env.CR_REQUIRE_ASAR_SIGN === '1') {
      throw new Error('CR_ASAR_SIGN_KEY is required when CR_REQUIRE_ASAR_SIGN=1')
    }
    return
  }
  const resourcesDir = resolveResourcesDir(context)
  const asarPath = path.join(resourcesDir, 'app.asar')
  if (!fs.existsSync(asarPath)) {
    throw new Error(`Expected packaged archive not found at ${asarPath}`)
  }
  const privateKey = rawKey.includes('BEGIN PRIVATE KEY')
    ? crypto.createPrivateKey(rawKey)
    : crypto.createPrivateKey({ key: Buffer.from(rawKey, 'base64'), format: 'der', type: 'pkcs8' })
  const digest = crypto.createHash('sha256').update(fs.readFileSync(asarPath)).digest()
  const payload = Buffer.concat([Buffer.from('cd-asar-v1|', 'ascii'), digest])
  const sig = crypto.sign(null, payload, privateKey)
  if (sig.length !== 64) {
    throw new Error(`Unexpected Ed25519 signature length: ${sig.length}`)
  }
  const sigPath = path.join(resourcesDir, 'app.asar.sig')
  fs.writeFileSync(sigPath, sig, { mode: 0o644 })
  console.log('[asar-sig] signed', asarPath, '->', sigPath)
}

module.exports = async function afterPack(context) {
  const exePath = resolveExecutable(context)
  console.log('[fuses] flipping Electron security fuses on', exePath)
  const fuses = {
    version: FuseVersion.V1,
    [FuseV1Options.RunAsNode]: false,
    [FuseV1Options.EnableCookieEncryption]: true,
    [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
    [FuseV1Options.EnableNodeCliInspectArguments]: false,
    [FuseV1Options.OnlyLoadAppFromAsar]: true
  }
  if (context.electronPlatformName === 'win32' || context.electronPlatformName === 'darwin') {
    fuses[FuseV1Options.EnableEmbeddedAsarIntegrityValidation] = true
  }
  await flipFuses(exePath, fuses)
  console.log('[fuses] applied OK')

  signAsarArchive(context)

  if (process.env.EVS_SKIP === '1') {
    console.log('[vmp] EVS_SKIP=1 — skipping VMP signing (no production Widevine licenses)')
    return
  }
  // Linux doesn't need VMP signing — the base project ships unsigned and the
  // tv/samsung license works on the Steam Deck. EVS sign-pkg also can't process Linux ELF binaries
  // from a Windows host. So only VMP-sign Windows/macOS packages.
  if (context.electronPlatformName === 'linux') {
    console.log('[vmp] linux target — skipping VMP signing (not required for L3 on Linux)')
    return
  }
  const dir = context.appOutDir
  const py = process.env.PYTHON || 'python'
  // Strip any HTTP(S) proxy (e.g. a Charles MITM) so the EVS API TLS isn't intercepted.
  const env = { ...process.env }
  for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'ALL_PROXY', 'all_proxy']) delete env[k]
  console.log('[vmp] sign-pkg', dir)
  execFileSync(py, ['-m', 'castlabs_evs.vmp', 'sign-pkg', dir], { stdio: 'inherit', env })
  console.log('[vmp] signed OK')
}
