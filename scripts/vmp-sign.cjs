const { execFileSync } = require('node:child_process')
const path = require('node:path')
const { flipFuses, FuseVersion, FuseV1Options } = require('@electron/fuses')

// electron-builder afterPack hook:
// 1. Flip Electron Fuses on every target so packaged binaries cannot be run as a bare Node runtime
//    (`ELECTRON_RUN_AS_NODE=1`) or attached via `--inspect` / `--remote-debugging-port`.
// 2. Production VMP-sign Windows/macOS builds with castLabs EVS so Widevine L3/VMP works against
//    production license servers (Linux does not require VMP signing).
//
// Set EVS_SKIP=1 to skip VMP signing (fuses are still applied).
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

module.exports = async function afterPack(context) {
  const exePath = resolveExecutable(context)
  console.log('[fuses] flipping Electron security fuses on', exePath)
  await flipFuses(exePath, {
    version: FuseVersion.V1,
    [FuseV1Options.RunAsNode]: false,
    [FuseV1Options.EnableCookieEncryption]: true,
    [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
    [FuseV1Options.EnableNodeCliInspectArguments]: false,
    [FuseV1Options.OnlyLoadAppFromAsar]: true
  })
  console.log('[fuses] applied OK')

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
