import { writable, get } from 'svelte/store'
import { watchTogether, leaveParty } from './session'
import { playSound } from './sounds'

// The full-screen "Joining… / You're in! / Couldn't join" moment. Lives in the root layout so the
// success art keeps playing while the guest is auto-routed into the host's episode.
// `avatar` is the other side's (the host's) CR avatar, when known; the card pairs it with yours.
export type JoinMoment = { kind: 'connecting' | 'success' | 'fail'; title: string; detail: string; avatar: string | null }
export const joinMoment = writable<JoinMoment | null>(null)

const JOIN_TIMEOUT_MS = 15_000
let settle: ((ok: boolean | null, detail?: string) => void) | null = null
let closeTimer: ReturnType<typeof setTimeout> | null = null

function show(kind: JoinMoment['kind'], title: string, detail: string, avatar: string | null) {
  if (closeTimer) clearTimeout(closeTimer)
  joinMoment.set({ kind, title, detail, avatar })
  if (kind === 'success') {
    playSound('join')
    closeTimer = setTimeout(() => joinMoment.set(null), 2200)
  } else if (kind === 'fail') {
    playSound('fail')
  }
}

/** Run a join attempt behind the connecting art; ends in the success chime or the fail card. */
export function joinRoom(
  who: string,
  connect: () => Promise<void>,
  avatar: string | null = null,
  opts: { timeoutMs?: number } = {}
): void {
  settle?.(null)
  show('connecting', `Joining ${who}…`, '', avatar)
  const timeoutMs = opts.timeoutMs ?? JOIN_TIMEOUT_MS
  const timeout = setTimeout(
    () => done(false, `${who} didn't answer. Check the code/PIN, or that you're close to the host.`),
    timeoutMs
  )
  let unsub = () => {}
  const done = (ok: boolean | null, detail = '') => {
    if (settle !== done) return
    settle = null
    clearTimeout(timeout)
    unsub()
    if (ok === null) return // cancelled or superseded
    if (ok) {
      const s = get(watchTogether)
      show('success', "You're in!", `Watching with ${s.hostName || who}`, s.hostAvatar || avatar)
    } else {
      void leaveParty(false)
      show('fail', "Couldn't join", detail, avatar)
    }
  }
  settle = done
  // Connected = guest session open with no error and not waiting for Host approval.
  unsub = watchTogether.subscribe((s) => {
    if (s.error) {
      done(false, s.error)
      return
    }
    if (s.active && s.role === 'guest' && s.connecting && s.joinStage) {
      joinMoment.update((cur) => (cur && cur.kind === 'connecting' ? { ...cur, detail: s.joinStage } : cur))
    }
    if (s.active && s.role === 'guest' && !s.connecting && !s.awaitingApproval && !s.error) done(true)
  })
  if (settle !== done) unsub() // settled synchronously, before `unsub` was assigned
  connect().catch((e: unknown) => done(false, e instanceof Error ? e.message : String(e)))
}

/** True while the moment needs input (connecting can be cancelled, a failure needs an OK). */
export function isJoinMomentBlocking(): boolean {
  const m = get(joinMoment)
  return !!m && m.kind !== 'success'
}

/** B / Cancel / OK: abandon a pending join, or close the card. */
export function dismissJoinMoment(): void {
  if (get(joinMoment)?.kind === 'connecting') {
    settle?.(null)
    void leaveParty(false)
  }
  if (closeTimer) clearTimeout(closeTimer)
  joinMoment.set(null)
}
