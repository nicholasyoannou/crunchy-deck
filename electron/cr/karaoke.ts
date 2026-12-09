// Karaoke versions of openings and endings, from kara.moe (the Karaoke Mugen song base). Looked up by a season's
// AniList id; each karaoke has a "hardsub" MP4 with the timed lyrics already burned in, so it plays in our plain
// <video> player like the AnimeThemes files.

export interface Kara {
  type: 'OP' | 'ED' | null
  order: number | null
  title: string
  plain: boolean // the standard cut (no "Full", "Alternative", "Off Vocal"… version tag)
  video: string
}

const HARDSUB_RE = /^[\w.-]+\.mp4$/

export function parseKaras(raw: any): Kara[] {
  return (raw?.content ?? []).flatMap((k: any) => {
    const file = String(k?.hardsubbed_mediafile ?? '')
    if (!HARDSUB_RE.test(file)) return []
    const code = (k.songtypes ?? []).map((t: any) => t?.name).find((n: string) => n === 'OP' || n === 'ED') ?? null
    const titles = k.titles ?? {}
    return [
      {
        type: code,
        order: typeof k.songorder === 'number' ? k.songorder : null,
        title: String(titles[k.titles_default_language] ?? titles.eng ?? Object.values(titles)[0] ?? ''),
        plain: !(k.versions ?? []).length,
        video: `https://kara.moe/hardsubs/${file}`
      }
    ]
  })
}

// Romaji spellings differ ("Yuusha" / "Yūsha" / "Yûsha"), so compare without accents or doubled long vowels.
const norm = (s: string) =>
  s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/ou|oo/g, 'o')
    .replace(/uu/g, 'u')
    .replace(/ii/g, 'i')
    .replace(/aa/g, 'a')
    .replace(/ee/g, 'e')
    .replace(/[^a-z0-9]/g, '')

// Or one letter apart, as romanizations of one title often are ("Zankyou Zanka" / "Zankyou Sanka").
function near(a: string, b: string): boolean {
  if (a === b) return true // (and the scan below would run off the end)
  if (Math.min(a.length, b.length) < 5) return false
  let i = 0
  while (a[i] === b[i]) i++
  return a.slice(i + 1) === b.slice(i + 1) || a.slice(i + 1) === b.slice(i) || a.slice(i) === b.slice(i + 1)
}

/** The karaoke video for one opening/ending: same song (by title, else by number), standard cut preferred. */
export function matchKaraoke(theme: { type: 'OP' | 'ED'; sequence: number; title: string }, karas: Kara[]): string | null {
  const same = karas.filter((k) => k.type === theme.type)
  const title = norm(theme.title)
  const exact = title ? same.filter((k) => norm(k.title) === title) : []
  const byTitle = exact.length ? exact : same.filter((k) => near(norm(k.title), title))
  const byOrder = same.filter((k) => k.order === theme.sequence) // only when kara.moe numbers it
  const pick = (list: Kara[]) => list.find((k) => k.plain) ?? list[0]
  return (pick(byTitle) ?? pick(byOrder))?.video ?? null
}

const cache = new Map<number, Kara[]>()

/** Every karaoke kara.moe has for one season (by AniList id); null when kara.moe can't be reached. */
export async function fetchKaras(anilistId: number): Promise<Kara[] | null> {
  const hit = cache.get(anilistId)
  if (hit) return hit
  try {
    const res = await fetch(`https://kara.moe/api/karas/search?q=eid:anilist,${anilistId}&size=200`, {
      headers: { Accept: 'application/json', 'User-Agent': 'crunchy-deck' },
      signal: AbortSignal.timeout(8_000)
    })
    if (!res.ok) return null
    const karas = parseKaras(await res.json())
    cache.set(anilistId, karas)
    return karas
  } catch {
    return null
  }
}
