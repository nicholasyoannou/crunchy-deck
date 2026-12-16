// Appends a bracketed countdown (e.g. " (in 26 days)") next to an upcoming date in Crunchyroll's
// availability_notes (e.g. "Premieres January 11th"). If the date is today or already past, the
// note is returned unchanged with nothing in brackets.

const MONTHS: Record<string, number> = {
  january: 0,
  jan: 0,
  february: 1,
  feb: 1,
  march: 2,
  mar: 2,
  april: 3,
  apr: 3,
  may: 4,
  june: 5,
  jun: 5,
  july: 6,
  jul: 6,
  august: 7,
  aug: 7,
  september: 8,
  sept: 8,
  sep: 8,
  october: 9,
  oct: 9,
  november: 10,
  nov: 10,
  december: 11,
  dec: 11
}

const MONTH_PAT =
  'january|jan\\.?|february|feb\\.?|march|mar\\.?|april|apr\\.?|may|june|jun\\.?|july|jul\\.?|august|aug\\.?|september|sept\\.?|sep\\.?|october|oct\\.?|november|nov\\.?|december|dec\\.?'

// Matches either "January 11th, 2027" / "Jan 11" or "11th January 2027" / "11 Jan".
const DATE_RE = new RegExp(
  `\\b(?:(?<m1>${MONTH_PAT})\\s+(?<d1>\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(?<y1>20\\d{2}))?|(?<d2>\\d{1,2})(?:st|nd|rd|th)?\\s+(?<m2>${MONTH_PAT})(?:,?\\s+(?<y2>20\\d{2}))?)\\b`,
  'i'
)

const MS_PER_DAY = 86_400_000
// When a note omits the year (e.g. "January 11"), a date within the last ~35 days is treated as
// recently passed rather than ~11 months away next year.
const MAX_INFERRED_DAYS = 330

function validDate(year: number, month: number, day: number): Date | null {
  const d = new Date(year, month, day)
  if (d.getFullYear() !== year || d.getMonth() !== month || d.getDate() !== day) return null
  return d
}

function dayDiff(from: Date, to: Date): number {
  const a = Date.UTC(from.getFullYear(), from.getMonth(), from.getDate())
  const b = Date.UTC(to.getFullYear(), to.getMonth(), to.getDate())
  return Math.round((b - a) / MS_PER_DAY)
}

function plural(n: number, unit: string): string {
  return `${n} ${unit}${n === 1 ? '' : 's'}`
}

function formatCountdown(from: Date, to: Date): string {
  const totalDays = dayDiff(from, to)
  if (totalDays <= 0) return ''

  let years = to.getFullYear() - from.getFullYear()
  let months = to.getMonth() - from.getMonth()
  let days = to.getDate() - from.getDate()

  if (days < 0) {
    months -= 1
    const prevMonthDays = new Date(to.getFullYear(), to.getMonth(), 0).getDate()
    days += prevMonthDays
  }
  if (months < 0) {
    years -= 1
    months += 12
  }

  if (years > 0) {
    if (months > 0) return `in ${plural(years, 'year')}, ${plural(months, 'month')}`
    if (days > 0) return `in ${plural(years, 'year')}, ${plural(days, 'day')}`
    return `in ${plural(years, 'year')}`
  }
  if (months > 0) {
    if (days > 0) return `in ${plural(months, 'month')}, ${plural(days, 'day')}`
    return `in ${plural(months, 'month')}`
  }
  return `in ${plural(totalDays, 'day')}`
}

export function formatAvailabilityNote(note: string, now = new Date()): string {
  const m = DATE_RE.exec(note)
  if (!m || !m.groups) return note

  const rawM2 = m.groups.m2
  if (rawM2 && (rawM2 === 'may' || rawM2 === 'march')) return note // avoid matching verbs like "Season 2 may ..."

  const monthRaw = (m.groups.m1 ?? rawM2 ?? '').toLowerCase().replace(/\.$/, '')
  const month = MONTHS[monthRaw]
  const day = Number(m.groups.d1 ?? m.groups.d2)
  const yearRaw = m.groups.y1 ?? m.groups.y2
  if (month === undefined || !Number.isInteger(day) || day < 1 || day > 31) return note

  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  let target: Date | null = null

  if (yearRaw) {
    target = validDate(Number(yearRaw), month, day)
  } else {
    const thisYear = validDate(today.getFullYear(), month, day)
    if (thisYear && dayDiff(today, thisYear) >= 0) {
      target = thisYear
    } else {
      const nextYear = validDate(today.getFullYear() + 1, month, day)
      if (nextYear && dayDiff(today, nextYear) <= MAX_INFERRED_DAYS) {
        target = nextYear
      }
    }
  }

  if (!target) return note
  const diff = dayDiff(today, target)
  if (diff <= 0) return note

  const rel = formatCountdown(today, target)
  if (!rel) return note

  const insertAt = m.index + m[0].length
  return `${note.slice(0, insertAt)} (${rel})${note.slice(insertAt)}`
}
