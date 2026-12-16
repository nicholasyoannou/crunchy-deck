// Audio and subtitles picked in the player last for the player session: every episode played without leaving the
// player uses them when it offers them, and the profile's preferences otherwise. Leaving the player forgets them.

/** The audio locale to play: the session's pick when this episode has it, else the profile's, else none. */
export function sessionAudio(chosen: string | null, profile: string | null | undefined, offered: (locale: string) => boolean): string | null {
  if (chosen && offered(chosen)) return chosen
  return profile && offered(profile) ? profile : null
}

/** The subtitle to show: 'off' when the session turned them off, the session's pick when this episode has it,
 *  else what the profile's preferences give (`fromProfile`). */
export function sessionSubtitle(chosen: string | null, offered: (locale: string) => boolean, fromProfile: string): string {
  if (chosen === 'off') return 'off'
  return chosen && offered(chosen) ? chosen : fromProfile
}
