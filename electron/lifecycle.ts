import { BrowserWindow } from 'electron'
import { readdirSync, readFileSync } from 'node:fs'
import { spawn } from 'node:child_process'

// FAST + COMPLETE teardown. Why not app.quit()/app.exit()?
//  - app.quit() runs Electron's graceful shutdown, which under gamescope stalls for SECONDS waiting on
//    the GPU/network service — that's the "obscene quit time".
//  - Even app.exit(0) leaves the GPU/zygote children alive; Steam's reaper then waits on the whole
//    process tree, so the NEXT launch hangs and the stale signed-in instance races the refresh token.
//  - A BrowserWindow left undestroyed leaves a surface gamescope keeps expecting → hung session.
// So: destroy windows (free the surface), a clean process.exit(0) so Steam's reaper gets a proper SIGCHLD,
// and every descendant SIGKILLed by a detached helper the moment main is gone. (Do NOT also SIGKILL our own process group — that races the
// reaper and leaves Big Picture stuck on "abort game".) Wired to app:quit, window-all-closed, SIGTERM, SIGINT.
export function killTreeAndExit(reason = 'quit'): void {
  console.log('[quit]', reason)

  // 1) Destroy windows synchronously so gamescope releases their surfaces immediately.
  try {
    for (const w of BrowserWindow.getAllWindows()) {
      try {
        w.destroy()
      } catch {
        /* already gone */
      }
    }
  } catch {
    /* ignore */
  }

  // 2) SIGKILL the whole descendant tree (renderers, GPU, zygote, utility) so nothing outlives us — but
  // only AFTER main has exited. Killing them while main is still running lets Chromium's IO thread see
  // the network service / GPU die during process.exit, try to relaunch them through the (already dead)
  // zygote, and abort with "GPU process isn't usable. Goodbye." → a SIGTRAP core dump on every quit.
  const doomed = descendantPids()
  if (doomed.length && !killAfterExit(doomed)) killNow(doomed)

  // 3) Hard exit via process.exit — NOT app.exit (runs Electron's graceful shutdown that stalls under
  // gamescope), and crucially NOT a process-group SIGKILL of ourselves (`kill(-pid)`): that terminates
  // main in a way that races Steam's reaper, so Steam sees the PID vanish without a clean SIGCHLD and
  // stays stuck thinking the game is running ("abort game" loop in Big Picture). The children die right
  // after (see killAfterExit), and a normal process.exit(0) lets the reaper observe the exit properly.
  process.exit(0)
}

/** Every descendant of this process, found by walking /proc. Empty off Linux. */
function descendantPids(): number[] {
  const doomed: number[] = []
  try {
    const childrenOf = new Map<number, number[]>()
    for (const d of readdirSync('/proc')) {
      if (!/^\d+$/.test(d)) continue
      try {
        const stat = readFileSync(`/proc/${d}/stat`, 'utf8')
        const ppid = Number(stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/)[1]) // [0]=state,[1]=ppid
        const arr = childrenOf.get(ppid) ?? []
        arr.push(Number(d))
        childrenOf.set(ppid, arr)
      } catch {
        /* pid vanished mid-scan */
      }
    }
    const walk = (root: number) => {
      for (const c of childrenOf.get(root) ?? []) {
        doomed.push(c)
        walk(c)
      }
    }
    walk(process.pid)
  } catch {
    /* /proc unavailable (non-Linux) */
  }
  return doomed
}

function killNow(pids: number[]): void {
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      /* already gone */
    }
  }
}

/**
 * Hand the SIGKILL to a tiny detached shell that waits for this process to be gone (polling every 20ms,
 * capped at ~2s in case nobody reaps us) and then kills the given pids. Returns false if it couldn't start.
 */
function killAfterExit(pids: number[]): boolean {
  const script =
    'main=$1; shift; i=0; ' +
    'while kill -0 "$main" 2>/dev/null && [ $i -lt 100 ]; do sleep 0.02; i=$((i+1)); done; ' +
    'kill -9 "$@" 2>/dev/null; exit 0'
  try {
    const child = spawn('/bin/sh', ['-c', script, 'crunchy-deck-reaper', String(process.pid), ...pids.map(String)], {
      detached: true,
      stdio: 'ignore'
    })
    child.unref()
    return typeof child.pid === 'number'
  } catch {
    return false
  }
}
