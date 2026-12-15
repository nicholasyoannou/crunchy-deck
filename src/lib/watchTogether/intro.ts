import { writable, get, derived } from 'svelte/store'
import { downloads } from '$lib/downloads/store'
import { playSound } from './sounds'

// First-visit explainer for Watch Together, laid out like the Switch 2's own feature introductions
// (GameChat / GameShare): a line-art scene beside a labelled sentence and small ◆ notes, then a
// "Setup complete"-style last page.
export type IntroScene = 'intro' | 'internet' | 'lan' | 'setup' | 'done'
export const INTRO_PAGES: { scene: IntroScene; label: string; main: string; notes: string[] }[] = [
  {
    scene: 'intro',
    label: 'About Watch Together',
    main: 'With Watch Together, you can watch anime with friends, perfectly in sync.',
    notes: [
      'Host a room for your friends to join, or join a room someone else is hosting. The host chooses what everyone watches.',
      "Watch Together is a CrunchyDeck feature. Everyone needs CrunchyDeck to join. Crunchyroll's own apps don't support it."
    ]
  },
  {
    scene: 'internet',
    label: 'Over the Internet',
    main: 'Friends anywhere can join your room using its room code.',
    notes: [
      'The host decides what plays, and everything syncs up automatically.',
      'Everyone watches on their own Crunchyroll account, so each person should have Crunchyroll Premium.'
    ]
  },
  {
    scene: 'lan',
    label: 'On the Same Wi-Fi',
    main: 'Friends on the same Wi-Fi, or nearby, can find your room without a code.',
    notes: [
      "Works while you're about, or travelling. Play something and everyone can watch it with you.",
      'Everyone needs CrunchyDeck and to be signed in to Crunchyroll.'
    ]
  },
  {
    // The second note is filled in by WatchTogetherIntro: it names only what this device still needs.
    scene: 'setup',
    label: 'Stream over Wi-Fi',
    main: 'Share your screen with friends nearby.',
    notes: ["Friends on your Wi-Fi watch exactly what's on your screen, even offline."]
  },
  {
    scene: 'done',
    label: '',
    main: "You're all set.\nSit back and enjoy watching together!",
    notes: []
  }
]

const SEEN_KEY = 'cr.wt.introSeen'
export const wtIntro = writable({ open: false, step: 0 })

/** Active onboarding pages for this build: omit the Stream over Wi-Fi setup step when the
 *  offline cache helper is not bundled (e.g. open-source builds from source). */
export const wtIntroPages = derived(downloads, (d) =>
  d.available ? INTRO_PAGES : INTRO_PAGES.filter((p) => p.scene !== 'setup')
)

/** While the explainer is on its Stream over Wi-Fi step it shows the download agreement and progress itself,
 *  so the app's general download-setup dialog (and its input trap) stays out of the way. */
export const introOwnsSetup = derived([wtIntro, wtIntroPages], ([s, pages]) => s.open && pages[s.step]?.scene === 'setup')
export const introHandlesSetup = (): boolean => get(introOwnsSetup)
/** Set while the explainer is installing, so it can't be closed mid-download. */
export const wtIntroBusy = writable(false)

export const isWtIntroOpen = (): boolean => get(wtIntro).open

/** Show the explainer on the first visit only. */
export function openWtIntroIfNew(): void {
  if (!localStorage.getItem(SEEN_KEY)) wtIntro.set({ open: true, step: 0 })
}

/** Finished or skipped (Y): don't show it again. */
export function closeWtIntro(): void {
  if (get(wtIntroBusy)) return
  // Skipped while the download agreement was showing: answer it, or the general dialog would pop up instead.
  if (get(introOwnsSetup) && get(downloads).consent) void window.cr?.downloads?.declineModule?.()
  localStorage.setItem(SEEN_KEY, '1')
  wtIntro.set({ open: false, step: 0 })
}

/** Next / back. Going next from the last page finishes it. */
export function stepWtIntro(delta: 1 | -1): void {
  const pages = get(wtIntroPages)
  const { step } = get(wtIntro)
  if (step + delta >= pages.length) {
    playSound('press')
    closeWtIntro()
    return
  }
  if (delta === 1) {
    playSound('press') // Next / OK
    if (step + 1 === pages.length - 1) playSound('success', 0.12) // arriving on "You're all set"
  }
  wtIntro.set({ open: true, step: Math.max(0, Math.min(pages.length - 1, step + delta)) })
}
